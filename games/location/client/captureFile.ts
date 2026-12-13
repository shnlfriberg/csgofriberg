export function validCaptureFile(file: File) {
  return (
    ['image/png', 'image/jpeg', 'image/webp'].includes(file.type) &&
    file.size > 0 &&
    file.size <= 16 * 1024 * 1024
  );
}
