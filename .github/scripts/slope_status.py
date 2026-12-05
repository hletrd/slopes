#!/usr/bin/env python3
"""Collects each Korean resort's slope and lift open status from its official site into slope-status.json.

Every resort has its own parser: a pure function from the fetched page or API response to
{'slopes': [...], 'lifts': [...]} so the fixtures in fixtures/slope_status can test it offline.
A resort that fails keeps its previous entry, marked ok: false, so one broken site never blanks the others.
"""
import argparse
import datetime
import json
import os
import re
import sys
import tempfile

import requests
from bs4 import BeautifulSoup

KST = datetime.timezone(datetime.timedelta(hours=9))
UA = ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36')
TIMEOUT = 20
# Session keys shared by every resort: 새벽 dawn, 주간 day, 야간 night, 심야/백야 late.
SESSIONS = ('dawn', 'day', 'night', 'late')


def clean(text):
    return re.sub(r'\s+', ' ', text or '').strip()


def item(name, sessions, level=None, note=None, group=None, is_open=None):
    sessions = {key: bool(value) for key, value in sessions.items() if key in SESSIONS and value is not None}
    entry = {'name': clean(name), 'open': any(sessions.values()) if is_open is None else bool(is_open), 'sessions': sessions}
    if level:
        entry['level'] = clean(level)
    if note:
        entry['note'] = clean(note)
    if group:
        entry['group'] = clean(group)
    return entry


def soup(html):
    return BeautifulSoup(html, 'html.parser')


def get(url, **kwargs):
    headers = {'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9'}
    headers.update(kwargs.pop('headers', {}))
    response = requests.get(url, headers=headers, timeout=TIMEOUT, **kwargs)
    response.raise_for_status()
    return response


def html_of(response):
    # Several of these servers omit the charset, and requests then falls back to ISO-8859-1.
    if not response.encoding or response.encoding.lower() == 'iso-8859-1':
        response.encoding = response.apparent_encoding or 'utf-8'
    return response.text


# 모나 용평: server-rendered tables, OPEN/CLOSE per day and night.
def parse_mona(html):
    page = soup(html)

    def rows(body):
        out, level = [], None
        for row in page.select(f'tbody#{body} tr'):
            header = row.find('th')
            if header:
                level = header.get_text(strip=True)
            cells = row.find_all('td')
            if len(cells) < 3:
                continue
            sessions = {'day': cells[1].get_text(strip=True) == 'OPEN', 'night': cells[2].get_text(strip=True) == 'OPEN'}
            out.append(item(cells[0].get_text(), sessions, level, cells[-1].get_text() if len(cells) > 3 else None))
        return out
    return {'slopes': rows('slopeStatus'), 'lifts': rows('liftStatus')}


# 알펜시아: the page embeds each slope's season date ranges and its own script compares them with today.
def parse_alpensia(html, today):
    match = re.search(r"\$\.parseJSON\('(.*?)'\);", html, re.S)
    rows = json.loads(match.group(1).replace('\\\\', '\\'))
    slopes = {}
    for row in rows:
        parts = [part.strip() for part in row['ski700ConditionStatusTitle'].split(' - ')]
        if len(parts) < 2 or parts[0] == '구분':
            continue
        slopes.setdefault(parts[0], {})['-'.join(parts[1:])] = (row.get('ski700ConditionStatusData') or '').strip()
    day = today.isoformat()

    def within(fields, start, end):
        return bool(fields.get(start) and fields.get(end) and fields[start] <= day <= fields[end])
    return {'scheduled': True, 'slopes': [
        item(name, {'day': within(fields, '주간-오픈일', '주간-종료일'), 'night': within(fields, '야간-오픈일', '야간-종료일')},
             fields.get('난이도'))
        for name, fields in slopes.items()]}


# 하이원: one table, the first row of each slope group carries the group name in a rowspan cell.
def parse_high1(html):
    out, group = [], None
    for row in soup(html).select('table.p-table tbody tr'):
        cells = row.find_all('td')
        if not cells:
            continue
        if cells[0].has_attr('rowspan'):
            group = clean(cells[0].get_text(' '))
            cells = cells[1:]
        if len(cells) < 4:
            continue
        sessions = {'day': cells[1].get_text(strip=True) == 'OPEN', 'night': cells[2].get_text(strip=True) == 'OPEN'}
        out.append(item(f'{group} {cells[0].get_text(strip=True)}', sessions, cells[3].get_text()))
    return {'slopes': out}


# 오투: names and status icons sit in two side-by-side tables with the same row order.
def parse_o2resort(html):
    page = soup(html)
    left = [row for row in page.select_one('div.skiLeftBox table').find_all('tr') if row.find('td')]
    right = [row for row in page.select_one('div.skiRightBox table').find_all('tr') if row.find('td')]
    if len(left) != len(right):
        raise ValueError(f'row mismatch {len(left)} != {len(right)}')
    out, level = [], None
    for names, icons in zip(left, right):
        cells = [cell.get_text(' ', strip=True) for cell in names.find_all('td')]
        if names.find('td', rowspan=True):
            level = cells.pop(0)
        name = cells[1] if len(cells) >= 6 else cells[0]
        states = []
        for cell in icons.find_all('td'):
            match = cell.img and re.search(r'icon_slope_(\w+)\.', cell.img.get('src', ''))
            states.append(match.group(1) == 'open' if match else None)
        out.append(item(name, {'day': states[0] if states else None, 'night': states[1] if len(states) > 1 else None},
                        level if len(cells) >= 6 else None))
    return {'slopes': out}


# 휘닉스: JSON with one row per slope and open session; a slope with no open session has a single bare row.
def parse_phoenix(rows):
    slopes = {}
    for row in rows:
        entry = slopes.setdefault(row['slopeNm'], {'level': row.get('dfflyNm'), 'sessions': {'day': False, 'night': False}})
        session = {'주간': 'day', '야간': 'night', '심야': 'late'}.get(row.get('slopeOpenDivNm'))
        if session:
            entry['sessions'][session] = row.get('slopeOpenYn') == 'Y'
    return {'slopes': [item(name, entry['sessions'], entry['level']) for name, entry in slopes.items()]}


# 웰리힐리: JSON keyed by slope code; zone names and levels live in the site's own script.
WELLI_ZONES = {'A': '알파', 'B': '브라보', 'C': '챌린지', 'D': '델타', 'E': '에코', 'S': '스타익스프레스'}
WELLI_LEVELS = {'A1': '상급', 'A2': '초급', 'A3': '초급', 'B1': '중급', 'B2': '중급', 'C1': '최상급', 'C2': '상급',
                'C3': '최상급', 'C4': '상급', 'C5': '상급', 'D1': '초급', 'D2': '최상급', 'D3': '상급', 'D+': '초급',
                'E1': '최상급', 'E2': '상급', 'E3': '최상급', 'S1': '중급', 'S2': '초급'}
WELLI_LIFTS = {'Alpha': '알파', 'New Alpha': '뉴알파', 'Bravo': '브라보', 'Challenge': '챌린지', 'Delta': '델타',
               'Echo': '에코', 'Family': '패밀리', 'Gondola': '곤돌라'}


def welli_sessions(row):
    return {'day': row.get('aftn') == 'Y', 'night': row.get('mngt') == 'Y', 'late': row.get('angt') == 'Y'}


def parse_wellihilli(slopes, lifts):
    out = []
    for row in slopes:
        code = row['dtlTp']
        if code not in WELLI_LEVELS:  # The site hides codes it has no name for (E+, Z1).
            continue
        name = 'A1 (펀파크)' if code == 'A1' else code
        out.append(item(name, welli_sessions(row), WELLI_LEVELS[code], row.get('rmrk'), WELLI_ZONES.get(code[0])))
    lift_out = [item(WELLI_LIFTS.get(row['dtlTp'], row['dtlTp']), welli_sessions(row), note=row.get('rmrk')) for row in lifts]
    return {'slopes': out, 'lifts': lift_out}


# 무주: lists with five session cells (새벽, 오전, 오후, 야간, 자정); an open cell has class "on".
def parse_muju(html):
    page = soup(html)

    def block(root):
        out = []
        for entry in root.select('div.course_list > ul > li') if root else []:
            cells_list = entry.find('ul', class_='color_check')
            if not cells_list:
                continue
            texts = [p.get_text(strip=True) for p in entry.find_all('p', recursive=False)]
            on = ['on' in (cell.get('class') or []) for cell in cells_list.find_all('li', recursive=False)]
            on += [False] * (5 - len(on))
            name = texts[1] if len(texts) >= 3 else texts[0]
            out.append(item(name, {'dawn': on[0], 'day': on[1] or on[2], 'night': on[3], 'late': on[4]}))
        return out
    return {'slopes': block(page.select_one('#slope')), 'lifts': block(page.select_one('#lift'))}


# 비발디파크: per-course entries line up with the day, night and late-night time zones in order.
def parse_vivaldi(data):
    body = data.get('body') or {}
    zones = body.get('dateTimezoneList') or []
    keys = [{'DAY': 'day', 'NIGHT': 'night', 'ALL_NIGHT': 'late'}.get(zone.get('statusTimezoneCd')) for zone in zones]
    out = []
    for course in (zones[0].get('courseList') or []) if zones else []:
        sessions = {}
        for key, state in zip(keys, course.get('dateCourseTimezoneList') or []):
            if key:
                sessions[key] = state.get('openCd') == 'OPEN'
        out.append(item(course['courseNm'], sessions, course.get('courseCdNm')))
    return {'slopes': out}


# 엘리시안 강촌: JSON rows with "1"/"0" flags per session.
ELYSIAN_KEY = '7Ji067mE64OQIOuCmOyLnOuCmOuniA=='  # The public key the official site's own script sends.


def parse_elysian(data):
    return {'slopes': [item(row['SLOPE'], {'dawn': row.get('EARLY_DAWN') == '1', 'day': row.get('WEEKLY') == '1',
                                          'night': row.get('NIGHT_TIME') == '1', 'late': row.get('LATE_AT_NIGHT') == '1'},
                            row.get('DIVISION'))
                       for row in data.get('data') or []]}


# 곤지암: a slope table with Open/Close text per session and a one-row lift table.
def parse_konjiam(html):
    tables = soup(html).select('table.chart-a1')
    slopes = []
    for row in tables[0].find_all('tr')[1:]:
        cells = [cell.get_text(strip=True) for cell in row.find_all(['th', 'td'])]
        if len(cells) < 5:
            continue
        slopes.append(item(cells[0], {'day': cells[2].lower() == 'open', 'night': cells[3].lower() == 'open',
                                      'late': cells[4].lower() == 'open'}, cells[1]))
    lifts = []
    if len(tables) > 1:
        rows = tables[1].find_all('tr')
        names = [cell.get_text(strip=True) for cell in rows[0].find_all(['th', 'td'])][1:]
        states = [cell.get_text(strip=True) for cell in rows[1].find_all(['th', 'td'])][1:] if len(rows) > 1 else []
        lifts = [item(name, {'day': state.lower() == 'open'}) for name, state in zip(names, states)]
    return {'slopes': slopes, 'lifts': lifts}


# 지산: one column per slope, one row per session, status as an icon image.
def parse_jisan(html):
    def table(node, with_level):
        rows = node.find_all('tr')
        names = [cell.get_text(strip=True) for cell in rows[0].find_all('th')][1:]
        levels = [cell.get_text(strip=True) for cell in rows[1].find_all('th')] if with_level else []
        out = []
        for index, name in enumerate(names):
            sessions = {}
            for row in rows[2 if with_level else 1:]:
                cells = row.find_all(['th', 'td'])
                if index + 1 >= len(cells):
                    continue
                key = {'주간': 'day', '야간': 'night', '심야': 'late'}.get(cells[0].get_text(strip=True).split('(')[0])
                image = cells[index + 1].img
                if key:
                    sessions[key] = bool(image) and image.get('src', '').endswith('slope_open.png')
            # Jisan numbers most slopes ("1-1", "3(어린이 전용)"), which reads better with a noun in front.
            label = f'슬로프 {name}' if with_level and name[:1].isdigit() else name
            out.append(item(label, sessions, levels[index] if index < len(levels) else None))
        return out
    tables = soup(html).select('table.slope_table')
    return {'slopes': table(tables[0], True), 'lifts': table(tables[1], False) if len(tables) > 1 else []}


# 오크밸리: JSON grouped by level; open1-open5 are the 09-13, 13-17, 17-18:30, 18:30-22 and 18:30-23 sessions.
# Each slope also has its own `open` flag, which the site sets even when no session flag is on.
def parse_oakvalley(data):
    data = data['data']
    slopes = [item(entry['name'], {'day': entry.get('open1') or entry.get('open2'), 'night': entry.get('open3') or entry.get('open4'),
                                   'late': entry.get('open5')}, group.get('levelCategoryValue'),
                   is_open=bool(entry.get('open')) or any(entry.get(f'open{index}') for index in range(1, 6)))
              for group in data.get('groups') or [] for entry in group.get('items') or []]
    return {'slopes': slopes, 'note': clean(data.get('description'))}


def fetch(resort, now):
    today = now.date()
    if resort == 'mona':
        return parse_mona(html_of(get('https://www.yongpyong.co.kr/kor/skiNboard/slope/openStatusBoard.do')))
    if resort == 'alpensia':
        return parse_alpensia(html_of(get('https://m.alpensia.com/ski/slope-now.do?lang=ko')), today)
    if resort == 'high1':
        return parse_high1(html_of(get('https://www.high1.com/ski/slopeView.do?key=748&mode=p')))
    if resort == 'o2resort':
        return parse_o2resort(html_of(get('https://www.o2resort.com/SKI/slopeOpen.jsp')))
    if resort == 'phoenix':
        return parse_phoenix(get('https://phoenixhnr.co.kr/api/snowpark/slope', headers={
            'Accept': 'application/json', 'Referer': 'https://phoenixhnr.co.kr/static/pyeongchang/snowpark/slope-lift?tabId=2'}).json())
    if resort == 'wellihilli':
        base = 'https://m.wellihillipark.com:8060/api/facilities/'
        lists = []
        for kind in ('slope_status', 'lift_status'):
            body = get(base + kind + '/list').json()
            if body.get('code') != '00':
                raise ValueError(f'{kind}: {body.get("message")}')
            lists.append(body['data'])
        return parse_wellihilli(*lists)
    if resort == 'muju':
        return parse_muju(html_of(get('https://www.mdysresort.com/convert_main_slope_221207.asp')))
    if resort == 'vivaldi':
        return parse_vivaldi(get('https://www.sonohotelsresorts.com/api/hms/user/management/statusSki/detail',
                                 params={'statusSeq': 1, 'statusYmd': today.strftime('%Y%m%d')},
                                 headers={'Referer': 'https://www.sonohotelsresorts.com/skiboard/status'}).json())
    if resort == 'elysian':
        response = requests.post('https://api.elysian.co.kr/api/v1/resort-Intro/slope-list', json={'ASLOPE_DATE': today.isoformat()},
                                 headers={'User-Agent': UA, 'Origin': 'https://www.elysian.co.kr', 'Referer': 'https://www.elysian.co.kr/',
                                          'x-api-key': ELYSIAN_KEY}, timeout=TIMEOUT)
        response.raise_for_status()
        return parse_elysian(response.json())
    if resort == 'konjiam':
        return parse_konjiam(html_of(get('https://www.konjiamresort.co.kr/ski/slopeOpenClose.dev')))
    if resort == 'jisan':
        return parse_jisan(html_of(get('https://www.jisanresort.co.kr/w/ski/slopes/info.asp')))
    if resort == 'oakvalley':
        return parse_oakvalley(get('https://api.oakvalley.co.kr/api/v1/skis/slopes', headers={'Origin': 'https://oakvalley.co.kr'}).json())
    raise KeyError(resort)


RESORTS = ('konjiam', 'jisan', 'elysian', 'vivaldi', 'oakvalley', 'wellihilli', 'phoenix',
           'alpensia', 'mona', 'high1', 'o2resort', 'muju')


def collect(previous, now, resorts=RESORTS, fetcher=fetch):
    stamp = now.isoformat(timespec='seconds')
    previous_resorts = previous.get('resorts') if isinstance(previous, dict) else None
    if not isinstance(previous_resorts, dict):
        previous_resorts = {}
    out = {'updatedAt': stamp, 'resorts': {}}
    for resort in resorts:
        try:
            result = fetcher(resort, now)
            if not result.get('slopes'):
                raise ValueError('no slopes parsed')
            out['resorts'][resort] = {'ok': True, 'checkedAt': stamp, 'updatedAt': stamp, **result}
        except Exception as error:  # noqa: BLE001 - one site's failure must not stop the others.
            print(f'{resort}: {type(error).__name__}: {error}', file=sys.stderr)
            kept = previous_resorts.get(resort)
            kept = dict(kept) if isinstance(kept, dict) else {}
            kept.update({'ok': False, 'checkedAt': stamp, 'error': f'{type(error).__name__}: {str(error)[:200]}'})
            out['resorts'][resort] = kept
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', default='slope-status.json')
    parser.add_argument('--only', nargs='*', choices=RESORTS, help='resort ids to fetch (default: all)')
    args = parser.parse_args()
    try:
        with open(args.output, encoding='utf-8') as file:
            previous = json.load(file)
    except (OSError, ValueError):
        previous = {}
    if not isinstance(previous, dict):
        previous = {}
    result = collect(previous, datetime.datetime.now(KST), args.only or RESORTS)
    if args.only and isinstance(previous.get('resorts'), dict):
        result['resorts'] = {**previous['resorts'], **result['resorts']}
    directory = os.path.dirname(os.path.abspath(args.output))
    with tempfile.NamedTemporaryFile('w', encoding='utf-8', dir=directory, delete=False, suffix='.tmp') as file:
        json.dump(result, file, ensure_ascii=False, separators=(',', ':'))
    os.chmod(file.name, 0o644)
    os.replace(file.name, args.output)
    failed = [resort for resort, entry in result['resorts'].items() if not entry.get('ok')]
    print(f'{len(result["resorts"]) - len(failed)} ok, failed: {failed}')


if __name__ == '__main__':
    main()
