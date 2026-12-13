import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SUBMISSION_LIMITS } from '@friberg/location-core';
import { validCaptureFile } from '../components/admin/location/api';
import { api, message } from './api';
import { requestId } from '../utils/requestId';
import type { Guess, MapDefinition } from './types';

export interface SubmissionPoint extends Guess { id: string; order: number; mapVersion: number }
type UploadInput = Guess & { id: string; pointId: string; mapVersion: number; note: string };
export interface SubmissionImage {
  id: string; name: string; file?: File; pointId: string; note: string;
  status: 'queued' | 'sending' | 'sent' | 'accepted' | 'rejected' | 'error'; error?: string; locked?: boolean;
}
type SubmissionReceipt = { status: 'pending' | 'accepted' | 'rejected'; reason?: string };

const CROP_SIZE = 360;
const BUSY_RETRY_DELAYS_MS = [600, 1_200] as const;

interface PreparedUpload {
  bytes: ArrayBuffer;
  contentType: string;
}

function waitWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function cropCenterLossless(image: HTMLImageElement): Promise<Blob | null> {
  if (image.naturalWidth <= CROP_SIZE && image.naturalHeight <= CROP_SIZE) return null;
  if (typeof document === 'undefined') return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = CROP_SIZE;
    canvas.height = CROP_SIZE;
    const context = canvas.getContext('2d');
    if (!context || typeof canvas.toBlob !== 'function') return null;
    const left = Math.floor((image.naturalWidth - CROP_SIZE) / 2);
    const top = Math.floor((image.naturalHeight - CROP_SIZE) / 2);
    context.drawImage(image, left, top, CROP_SIZE, CROP_SIZE, 0, 0, CROP_SIZE, CROP_SIZE);
    return await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((blob) => resolve(blob), 'image/png');
    });
  } catch {
    return null;
  }
}

async function prepareUploadImage(file: File): Promise<PreparedUpload> {
  const url = URL.createObjectURL(file);
  try {
    const loaded = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      const timer = window.setTimeout(() => done('LOCATION_INVALID_ASSET'), 15_000);
      const done = (code?: string) => {
        window.clearTimeout(timer); image.onload = null; image.onerror = null;
        if (code) { image.src = ''; reject(new Error(code)); }
        else resolve(image);
      };
      image.onload = () => done(image.naturalWidth < CROP_SIZE || image.naturalHeight < CROP_SIZE
        ? 'LOCATION_CAPTURE_TOO_SMALL' : image.naturalWidth * image.naturalHeight > 16_000_000
          ? 'LOCATION_INVALID_ASSET' : undefined);
      image.onerror = () => done('LOCATION_INVALID_ASSET'); image.src = url;
    });
    const cropped = await cropCenterLossless(loaded);
    loaded.src = '';
    if (cropped && cropped.size > 0 && cropped.size < file.size) {
      return { bytes: await cropped.arrayBuffer(), contentType: cropped.type || 'image/png' };
    }
    return { bytes: await file.arrayBuffer(), contentType: file.type };
  } finally { URL.revokeObjectURL(url); }
}

export function useSubmissionBatch(onSubmitted: () => void, allowed: boolean, userId: number | null) {
  const { t } = useTranslation();
  const [points, setPoints] = useState<SubmissionPoint[]>([]);
  const [images, setImages] = useState<SubmissionImage[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [imageId, setImageId] = useState('');
  const [marking, setMarking] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [progress, setProgress] = useState({ current: 0, total: 0, percent: 0 });
  const mounted = useRef(true);
  const running = useRef(false);
  const nextOrder = useRef(1);
  const attempts = useRef(new Map<string, { input: UploadInput; userId: number; payload?: PreparedUpload }>());
  const permission = useRef({ allowed, userId });
  permission.current = { allowed, userId };
  const controller = useRef<AbortController>();
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; controller.current?.abort(); };
  }, []);
  useEffect(() => {
    // An interrupted upload keeps its UUID and original owner for a safe retry.
    return () => { if (running.current) controller.current?.abort(); };
  }, [allowed, userId]);
  useEffect(() => {
    if (!images.some(row => row.file)) return;
    const preventLoss = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', preventLoss);
    return () => window.removeEventListener('beforeunload', preventLoss);
  }, [images]);
  const selected = points.find(point => point.id === selectedId);
  const selectedImage = images.find(row => row.id === imageId);
  const pointLocked = (id: string) => images.some(row => row.pointId === id && (row.locked || ['sent', 'accepted', 'rejected'].includes(row.status)));
  const selectPoint = (id: string) => { if (!running.current) { setSelectedId(id); setMarking(false); } };
  const place = (guess: Guess, map: MapDefinition) => {
    if (running.current) return;
    setError('');
    if (!marking && selected) {
      if (pointLocked(selected.id)) return;
      setPoints(items => items.map(point => point.id === selected.id ? { ...point, ...guess, mapVersion: map.version } : point));
      return;
    }
    if (points.length >= SUBMISSION_LIMITS.points) { setError(t('location.submissionPointLimit')); return; }
    const point = { ...guess, id: requestId(), order: nextOrder.current++, mapVersion: map.version };
    setPoints(items => [...items, point]); setSelectedId(point.id);
    // Also support selecting images before the very first pin.
    setImages(items => items.map(row => !row.pointId && !row.locked ? { ...row, pointId: point.id } : row));
  };
  const queue = (files: File[]) => {
    if (running.current) return;
    setError(''); setNotice('');
    const added: SubmissionImage[] = [];
    let bytes = images.reduce((sum, row) => sum + (row.file?.size || 0), 0);
    for (const file of files) {
      if (!validCaptureFile(file)) { setError(t('location.uploadImageLimit')); continue; }
      if (images.filter(row => row.file).length + added.length >= SUBMISSION_LIMITS.batchImages || bytes + file.size > SUBMISSION_LIMITS.batchBytes) {
        setError(t('location.submissionQueueLimit')); break;
      }
      // Only reject the same browser File object; different same-name images may be valid.
      if ([...images, ...added].some(row => row.file === file)) continue;
      added.push({ id: requestId(), file, name: file.name, pointId: selectedId, note: '', status: 'queued' }); bytes += file.size;
    }
    if (added.length) { setImages(items => [...items, ...added]); setImageId(added[0].id); }
  };
  const updateImage = (id: string, change: Partial<Pick<SubmissionImage, 'pointId' | 'note'>>) => {
    if (running.current) return;
    setImages(items => items.map(row => row.id === id && row.file && !row.locked
      ? { ...row, ...change, status: 'queued', error: undefined } : row));
  };
  const removeImage = (id: string) => {
    if (running.current) return;
    attempts.current.delete(id); setImages(items => items.filter(row => row.id !== id));
    if (imageId === id) setImageId(images.find(row => row.id !== id)?.id || '');
  };
  const removePoint = () => {
    if (running.current || images.some(row => row.pointId === selectedId)) return;
    setPoints(items => items.filter(point => point.id !== selectedId)); setSelectedId(''); setMarking(true);
  };
  const remaining = images.filter(row => row.file);
  const canSubmit = remaining.length > 0 && remaining.every(row => points.some(point => point.id === row.pointId));
  const submit = async () => {
    if (running.current || !canSubmit || !permission.current.allowed || permission.current.userId === null) return;
    const submittingUser = permission.current.userId;
    if (remaining.some(row => { const attempt = attempts.current.get(row.id); return attempt && attempt.userId !== submittingUser; })) {
      setError(t('location.submissionAccountChanged')); return;
    }
    running.current = true; setBusy(true); setError(''); setNotice('');
    controller.current = new AbortController();
    let sent = 0;
    let rejected = 0;
    try {
      for (let index = 0; index < remaining.length && mounted.current; index++) {
        if (!permission.current.allowed || permission.current.userId !== submittingUser || controller.current.signal.aborted) break;
        const row = remaining[index]; const file = row.file!;
        const point = points.find(point => point.id === row.pointId)!;
        const patch = (value: Partial<SubmissionImage>) => {
          if (mounted.current) setImages(items => items.map(item => item.id === row.id ? { ...item, ...value } : item));
        };
        setProgress({ current: index + 1, total: remaining.length, percent: 0 });
        patch({ status: 'sending', error: undefined });
        try {
          const previous = attempts.current.get(row.id);
          const payload = previous?.payload ?? await prepareUploadImage(file);
          if (!mounted.current || !permission.current.allowed || permission.current.userId !== submittingUser || controller.current.signal.aborted) break;
          const input = previous?.input || { id: row.id, pointId: point.id, mapId: point.mapId,
            floorId: point.floorId, u: point.u, v: point.v, mapVersion: point.mapVersion, note: row.note.trim() };
          const metadata = encodeURIComponent(JSON.stringify(input));
          if (metadata.length > 8192) throw new Error('LOCATION_SUBMISSION_METADATA_TOO_LARGE');
          if (!permission.current.allowed || permission.current.userId !== submittingUser || controller.current.signal.aborted) break;
          attempts.current.set(row.id, { input, userId: submittingUser, payload }); patch({ locked: true });
          let response: { data: SubmissionReceipt } | undefined;
          for (let busyAttempt = 0; ; busyAttempt++) {
            try {
              response = await api.post<SubmissionReceipt>('/location/submissions', payload.bytes, {
                headers: { 'Content-Type': payload.contentType, 'X-Location-Submission': metadata }, signal: controller.current.signal, timeout: 60_000,
                onUploadProgress: event => mounted.current && setProgress({ current: index + 1, total: remaining.length,
                  percent: Math.min(99, Math.round(event.loaded / (event.total || payload.bytes.byteLength || file.size) * 100)) }),
              });
              break;
            } catch (postError) {
              const postResponse = (postError as { response?: { status?: number; data?: { code?: string } } }).response;
              const isTransientBusy = postResponse?.status === 429 && postResponse.data?.code === 'LOCATION_BUSY';
              if (!isTransientBusy || busyAttempt >= BUSY_RETRY_DELAYS_MS.length) throw postError;
              const waited = await waitWithSignal(BUSY_RETRY_DELAYS_MS[busyAttempt], controller.current.signal);
              if (!waited || !mounted.current || !permission.current.allowed || permission.current.userId !== submittingUser) throw postError;
            }
          }
          const status = response!.data.status;
          if (!['pending', 'accepted', 'rejected'].includes(status)) throw new Error('UNCONFIRMED_SUBMISSION');
          if (status === 'rejected') rejected++; else sent++;
          attempts.current.delete(row.id);
          // Release the original bitmap/file once the server has acknowledged it.
          patch({ status: status === 'pending' ? 'sent' : status, file: undefined, locked: false,
            error: status === 'rejected' ? t('location.submissionRejectedRetry') : undefined });
        } catch (e) {
          if (!mounted.current) break;
          const status = (e as { response?: { status?: number } }).response?.status;
          const localError = e instanceof Error && e.message.startsWith('LOCATION_');
          const definiteRejection = localError || (status !== undefined && status >= 400 && status < 500 && status !== 429);
          if (definiteRejection) attempts.current.delete(row.id);
          patch({ status: 'error', error: localError ? t(`location.errors.${e.message}`) : message(e), locked: attempts.current.has(row.id) });
          // Stop on outages/quotas; do not burn the rest of the batch's requests.
          if (!localError && (!status || status === 429 || status >= 500 || status === 401 || status === 403)) break;
        }
      }
    } finally {
      running.current = false;
      if (mounted.current) {
        setImages(items => items.map(row => row.status === 'sending' ? { ...row, status: 'queued' } : row));
        setBusy(false); setNotice(t('location.submissionBatchResult', { count: sent }) + (rejected ? ' ' + t('location.submissionBatchRejected', { count: rejected }) : ''));
        onSubmitted();
      }
    }
  };
  return { points, images, selectedId, setSelectedId, imageId, setImageId, selected, selectedImage,
    marking, setMarking, busy, error, notice, progress, selectPoint, pointLocked, place, queue, updateImage,
    removeImage, removePoint, submit, canSubmit, remaining: remaining.length };
}
