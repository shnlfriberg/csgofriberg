import base64
import getpass
import json
import sys
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen


def check(password):
    auth = base64.b64encode(f'admin:{password}'.encode()).decode()

    def query(path, **params):
        url = 'http://127.0.0.1:3300/api/' + path
        if params:
            url += '?' + urlencode(params)
        request = Request(url, headers={'Authorization': 'Basic ' + auth})
        with urlopen(request, timeout=8) as response:
            return json.load(response)

    def metrics(expression):
        result = query('datasources/proxy/uid/vm/api/v1/query', query=expression)
        return [float(item['value'][1]) for item in result['data']['result']]

    print('Grafana:', query('health')['version'])
    dashboard = query('dashboards/uid/friberg-overview')['dashboard']
    print('Dashboard:', dashboard['title'])
    failures = []
    for panel in dashboard['panels']:
        for target in panel['targets']:
            if panel['datasource']['uid'] == 'logs':
                result = query('datasources/proxy/uid/logs/loki/api/v1/query_range',
                               query=target['expr'], limit=1, since='1h')['data']['result']
            else:
                result = metrics(target['expr'])
            if not result:
                failures.append(f"{panel['id']}-{target['refId']}")
    print('Panels:', len(dashboard['panels']), 'Empty queries:', failures)
    game = query('dashboards/uid/friberg-game')['dashboard']
    expressions = [target['expr'] for panel in game['panels'] for target in panel['targets']]
    populated = sum(bool(metrics(expression)) for expression in expressions)
    print('Dashboard:', game['title'], 'Panels:', len(game['panels']), 'Queries with data:', populated, '/', len(expressions))
    exports = metrics('friberg_game_export_up')
    print('Game exports:', exports or 'waiting for application rollout')
    if exports or '--require-game' in sys.argv:
        if (exports != [1, 1] or len(metrics('time() - friberg_game_sample_timestamp_seconds < 120')) != 2
                or metrics('friberg_presence_up') != [1] or len(metrics('friberg_online_users')) != 1
                or not metrics('friberg_mode_active') or len(metrics('friberg_socket_active')) != 2
                or len(metrics('friberg_event_loop_p99_seconds')) != 2
                or len(metrics('friberg_pool_connections')) != 6):
            failures.append('game metrics missing or stale')
    targets = metrics('up')
    ready = metrics('friberg_ready')
    print('Targets:', targets, 'Ready:', ready)
    groups = query('prometheus/grafana/api/v1/rules')['data']['groups']
    rules = [(rule['name'], rule['health'], rule['state']) for group in groups
             if group['name'] == 'friberg' for rule in group['rules']]
    print('Alert rules:', rules)
    if failures:
        print('Failed checks:', failures)
    if (failures or len(targets) < 6 or min(targets) != 1 or ready != [1, 1]
            or metrics('node_textfile_scrape_error') != [0]
            or metrics('pg_up') != [1] or metrics('redis_up') != [1]
            or metrics('pg_exporter_last_scrape_error') != [0]
            or len(rules) != 2 or any(health != 'ok' or state != 'inactive' for _, health, state in rules)):
        raise SystemExit(1)


if __name__ == '__main__':
    initial = Path(__file__).resolve().parent / 'private/grafana'
    check(getpass.getpass() if '--prompt' in sys.argv else initial.read_text().strip())
