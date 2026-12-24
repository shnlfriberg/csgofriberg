import io
import json
import math
import re
import subprocess
import tarfile
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import urlopen


SIGNALS = Path(__file__).resolve().parent / 'signals'
SERVICES = ('app-1', 'app-2', 'postgres', 'redis')
EVENT = re.compile(r'^\[(server(?::[a-z-]{1,48})?|runtime:lag|shutdown:[a-z-]{1,48})\]')
LABEL = re.compile(r'[A-Za-z0-9:._-]{1,80}')
ROUTE = re.compile(r'[A-Z_-]+ /api/(?:[a-zA-Z0-9_:/.-]*|<unmatched>)')


def snapshot(identity):
    result = subprocess.run(['/usr/bin/docker', 'cp', f'{identity}:/tmp/friberg-game.json', '-'],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=2, check=True)
    with tarfile.open(fileobj=io.BytesIO(result.stdout), mode='r:') as archive:
        member = archive.next()
        if not member or not member.isfile() or member.size > 1024 * 1024:
            raise ValueError('invalid snapshot')
        return json.load(archive.extractfile(member))


def business_metrics(data, service, now):
    if not -5 <= now - data['sampledAt'] / 1000 <= 90:
        raise ValueError('stale snapshot')
    lines = []

    def sample(name, value, **labels):
        if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
            raise ValueError('invalid sample')
        dimensions = ','.join(f'{key}="{label}"' for key, label in {'service': service, **labels}.items())
        lines.append(f'friberg_{name}{{{dimensions}}} {value}')

    def histogram(name, item, bounds, **labels):
        if len(bounds) != len(item['histogram']) or bounds[-1] != '+Inf':
            raise ValueError('invalid histogram')
        total = 0
        for limit, count in zip(bounds, item['histogram']):
            total += count
            upper = '+Inf' if limit == '+Inf' else str(float(limit) / 1000).removesuffix('.0')
            sample(name + '_seconds_bucket', total, le=upper, **labels)
        if total != item['requests']:
            raise ValueError('inconsistent bucket counts')
        sample(name + '_seconds_count', total, **labels)
        sample(name + '_seconds_sum', item['totalMs'] / 1000, **labels)

    sample('game_sample_timestamp_seconds', data['sampledAt'] / 1000)
    sample('event_loop_p99_seconds', data['eventLoop']['p99Ms'] / 1000)
    sample('event_loop_utilization', data['eventLoop']['utilization'])
    sample('heap_used_bytes', data['heapUsedMb'] * 1024 ** 2)
    memory = data.get('memory')
    if memory:
        sample('rss_bytes', memory['rssMb'] * 1024 ** 2)
        sample('external_bytes', memory['externalMb'] * 1024 ** 2)
        sample('array_buffers_bytes', memory['arrayBuffersBytes'])
        sample('old_space_used_bytes', memory['oldSpaceUsedBytes'])
        sample('heap_limit_bytes', memory['heapLimitBytes'])
        sample('major_gc_total', memory['majorGcCount'])
        if memory.get('afterMajorGc'):
            sample('heap_after_major_gc_bytes', memory['afterMajorGc']['heapUsedBytes'])
            sample('major_gc_sample_timestamp_seconds', memory['afterMajorGc']['sampledAt'] / 1000)
    for game, caches in data.get('caches', {}).items():
        for cache, stats in caches.items():
            if not LABEL.fullmatch(game) or not LABEL.fullmatch(cache):
                continue
            for field in ('entries', 'bytes', 'builds', 'hits', 'coalesced', 'evictions', 'oversized'):
                suffix = '' if field in ('entries', 'bytes') else '_total'
                sample('cache_' + field + suffix, stats[field], game=game, cache=cache)
    for state in ('used', 'free', 'pending'):
        sample('pool_connections', data['pool'][state], state=state)
    http = data['http']
    for route, item in http['routes'].items():
        if len(route) > 180 or not ROUTE.fullmatch(route):
            continue
        method, path = route.split(' ', 1)
        if path.startswith('/api/health'):
            continue
        histogram('http', item, http['bounds'], route=path, method=method)
        sample('http_5xx_total', item['serverErrors'], route=path, method=method)
        sample('http_response_bytes_total', item['bodyBytes'], route=path, method=method)
    socket = data['websocket']
    sample('socket_active', socket['active'])
    sample('socket_connections_total', socket['connections'])
    sample('socket_bytes_total', socket['receivedBytes'], direction='in')
    sample('socket_bytes_total', socket['sentBytes'], direction='out')
    for key, count in socket['events'].items():
        direction, _, event = key.partition(':')
        if direction in ('in', 'out') and LABEL.fullmatch(event):
            sample('socket_events_total', count, event=event, direction=direction)
    for event, item in socket['acknowledgements'].items():
        if LABEL.fullmatch(event):
            histogram('socket_ack', item, http['bounds'], event=event)
    queue = data['matchmaking']
    for game, item in queue['games'].items():
        if LABEL.fullmatch(game):
            histogram('match_wait', item, queue['latencyBucketUpperMs'], game=game)
    return lines


def presence_metrics(snapshots, now):
    latest = None
    for presence in snapshots:
        if not isinstance(presence, dict) or not isinstance(presence.get('modes'), dict):
            continue
        if not presence['modes'] or not all(LABEL.fullmatch(mode) for mode in presence['modes']):
            continue
        if not all(type(value) is int and value >= 0 for value in (
                presence.get('updatedAt'), presence.get('onlineUsers'), *presence['modes'].values())):
            continue
        if -5000 <= now * 1000 - presence['updatedAt'] <= 100000:
            if not latest or presence['updatedAt'] > latest['updatedAt']:
                latest = presence
    if not latest:
        return ['friberg_presence_up 0']
    return ['friberg_presence_up 1', f'friberg_presence_timestamp_seconds {latest["updatedAt"] / 1000}',
            f'friberg_online_users {latest["onlineUsers"]}',
            *(f'friberg_mode_active{{mode="{mode}"}} {value}' for mode, value in latest['modes'].items())]


def docker(*args):
    result = subprocess.run(['/usr/bin/docker', *args], stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, timeout=4, encoding='utf-8', errors='replace')
    if args[0] == 'inspect':
        return '\n'.join(line for line in result.stdout.splitlines() if line.startswith('/csgofriberg-'))
    return result.stdout if result.returncode == 0 else ''


def read_values(path):
    return {key: int(value) for key, value in (line.split() for line in path.read_text().splitlines())}


def readiness(port):
    try:
        with urlopen(f'http://127.0.0.1:{int(port)}/api/health/ready', timeout=2) as response:
            return int(response.status == 200 and json.load(response)['ok'])
    except (URLError, OSError, ValueError, KeyError):
        return 0


def collect():
    now = int(time.time())
    previous = SIGNALS / 'since'
    start = max(now - 120, int(previous.read_text())) if previous.exists() else now - 30
    metrics = [f'friberg_sample_timestamp_seconds {now}']
    snapshots = []
    log = SIGNALS / 'events.log'
    if log.exists() and log.stat().st_size >= 4 * 1024 * 1024:
        log.replace(SIGNALS / 'events.old')
    names = [f'csgofriberg-{service}-1' for service in SERVICES]
    template = ('{{.Name}} {{.Id}} {{.State.Status}} {{.RestartCount}} '
                '{{if eq (index .Config.Labels "io.friberg.game-metrics") "1"}}1{{else}}0{{end}} {{json .NetworkSettings.Ports}}')
    containers = {}
    for line in docker('inspect', '--format', template, *names).splitlines():
        name, identity, status, restarts, enabled, ports = line.split(' ', 5)
        containers[name.lstrip('/')] = (identity, status, restarts, enabled, json.loads(ports))
    with log.open('a', encoding='utf-8') as events:
        for service, name in zip(SERVICES, names):
            labels = f'{{service="{service}"}}'
            running = name in containers and containers[name][1] == 'running'
            metrics.append(f'friberg_container_up{labels} {int(running)}')
            if not running:
                continue
            identity, _, restarts, enabled, ports = containers[name]
            group = Path('/sys/fs/cgroup/system.slice') / f'docker-{identity}.scope'
            try:
                memory = int((group / 'memory.current').read_text())
                inactive = read_values(group / 'memory.stat')['inactive_file']
                metrics.extend([
                    f'friberg_memory_working_set_bytes{labels} {max(0, memory - inactive)}',
                    f'friberg_memory_limit_bytes{labels} {int((group / "memory.max").read_text())}',
                    f'friberg_cpu_seconds_total{labels} {read_values(group / "cpu.stat")["usage_usec"] / 1e6}',
                    f'friberg_restarts_total{labels} {restarts}',
                ])
                counts = read_values(group / 'memory.events')
                for event in ('max', 'oom_kill'):
                    metrics.append(f'friberg_memory_{event}_total{labels} {counts[event]}')
            except FileNotFoundError:
                continue
            if not service.startswith('app-'):
                continue
            if enabled == '1':
                try:
                    data = snapshot(identity)
                    metrics.extend(business_metrics(data, service, now))
                    snapshots.append(data.get('presence'))
                    metrics.append(f'friberg_game_export_up{labels} 1')
                except (OSError, subprocess.SubprocessError, tarfile.TarError, ValueError, KeyError,
                        TypeError, IndexError, AttributeError, OverflowError, RecursionError):
                    metrics.append(f'friberg_game_export_up{labels} 0')
            for binding in ports.get('3000/tcp') or []:
                if binding['HostIp'] == '127.0.0.1':
                    ready = readiness(binding['HostPort'])
                    metrics.append(f'friberg_ready{labels} {ready}')
                    if not ready or now // 300 != start // 300 or not previous.exists():
                        print(service, 'ready' if ready else 'not_ready', file=events)
                    break
            output = docker('logs', '--since', str(start), '--until', str(now), '--tail', '100', identity)
            for line in output.splitlines():
                match = EVENT.match(line)
                if match:
                    print(service, match[1], file=events)
    if snapshots:
        metrics.extend(presence_metrics(snapshots, now))
    temporary = SIGNALS / 'sample.tmp'
    temporary.write_text('\n'.join(metrics) + '\n')
    temporary.replace(SIGNALS / 'friberg.prom')
    previous.write_text(str(now))


if __name__ == '__main__':
    collect()
