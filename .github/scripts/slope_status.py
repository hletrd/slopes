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
HOUR_KEYS = ('dawn', 'day', 'grooming', 'night', 'late')
TIME_RANGE_RE = re.compile(r'(\d{1,2}:\d{2})\s*[~-]\s*(\d{1,2}:\d{2})')
GROOMING_RE = re.compile(r'정설|정비|브레이크')


def clean(text):
    return re.sub(r'\s+', ' ', text or '').strip()


def normalize_hhmm(value):
    text = clean(value)
    if re.fullmatch(r'\d{4}', text):
        return f'{text[:2]}:{text[2:]}'
    match = re.fullmatch(r'(\d{1,2}):(\d{2})', text)
    return f'{int(match.group(1)):02d}:{match.group(2)}' if match else None


def format_range(start, end):
    a, b = normalize_hhmm(start), normalize_hhmm(end)
    return f'{a}~{b}' if a and b else None


def find_range(text):
    match = TIME_RANGE_RE.search(text or '')
    return format_range(match.group(1), match.group(2)) if match else None


def to_minutes(hhmm):
    h, m = (int(part) for part in hhmm.split(':'))
    return h * 60 + m


def finalize_hours(hours):
    out = {key: value for key, value in (hours or {}).items() if key in HOUR_KEYS and value}
    if 'grooming' not in out and out.get('day') and out.get('night'):
        day_end = out['day'].split('~')[1]
        night_start = out['night'].split('~')[0]
        gap = to_minutes(night_start) - to_minutes(day_end)
        if 30 <= gap <= 180:
            out['grooming'] = f'{day_end}~{night_start}'
    return out


def item(name, sessions, level=None, note=None, group=None, is_open=None, grooming=False):
    sessions = {key: bool(value) for key, value in sessions.items() if key in SESSIONS and value is not None}
    entry = {'name': clean(name), 'open': any(sessions.values()) if is_open is None else bool(is_open), 'sessions': sessions}
    if grooming:
        entry['grooming'] = True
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
    hours = {}
    slope_body = page.select_one('tbody#slopeStatus')
    table = slope_body.find_parent('table') if slope_body else None
    if table and table.thead:
        header_rows = table.thead.find_all('tr')
        if len(header_rows) >= 2:
            times = [find_range(cell.get_text(' ', strip=True)) for cell in header_rows[1].find_all(['th', 'td'])]
            if len(times) >= 1 and times[0]:
                hours['day'] = times[0]
            if len(times) >= 2 and times[1]:
                hours['night'] = times[1]

    def rows(body):
        out, level = [], None
        for row in page.select(f'tbody#{body} tr'):
            header = row.find('th')
            if header:
                level = header.get_text(strip=True)
            cells = row.find_all('td')
            if len(cells) < 3:
                continue
            day_text, night_text = cells[1].get_text(strip=True), cells[2].get_text(strip=True)
            note = cells[-1].get_text() if len(cells) > 3 else None
            sessions = {'day': day_text == 'OPEN', 'night': night_text == 'OPEN'}
            grooming = bool(GROOMING_RE.search(f'{day_text} {night_text} {note or ""}'))
            out.append(item(cells[0].get_text(), sessions, level, note, grooming=grooming))
        return out
    result = {'slopes': rows('slopeStatus'), 'lifts': rows('liftStatus')}
    hours = finalize_hours(hours)
    if hours:
        result['hours'] = hours
    return result


# 알펜시아: the page embeds each slope's season date ranges and its own script compares them with today.
def parse_alpensia(html, today):
    match = re.search(r"\$\.parseJSON\('(.*?)'\);", html, re.S)
    if not match:
        raise ValueError('alpensia status json not found')
    rows = json.loads(match.group(1).replace('\\\\', '\\'))
    slopes, hours = {}, {}
    for row in rows:
        parts = [part.strip() for part in row['ski700ConditionStatusTitle'].split(' - ')]
        if len(parts) < 2:
            continue
        if parts[0] == '구분':
            text_value = (row.get('ski700ConditionStatusData') or '').strip()
            if parts[-1] == '주간':
                hours['day'] = find_range(text_value)
            elif parts[-1] == '야간':
                hours['night'] = find_range(text_value)
            continue
        slopes.setdefault(parts[0], {})['-'.join(parts[1:])] = (row.get('ski700ConditionStatusData') or '').strip()
    day = today.isoformat()

    def within(fields, start, end):
        return bool(fields.get(start) and fields.get(end) and fields[start] <= day <= fields[end])
    result = {'scheduled': True, 'slopes': [
        item(name, {'day': within(fields, '주간-오픈일', '주간-종료일'), 'night': within(fields, '야간-오픈일', '야간-종료일')},
             fields.get('난이도'))
        for name, fields in slopes.items()]}
    hours = finalize_hours(hours)
    if hours:
        result['hours'] = hours
    return result


# 하이원: one table, the first row of each slope group carries the group name in a rowspan cell.
# Operating hours: 공식 이용요금(key=750) 정설시간 16:00~18:00 및 리프트 안내(key=749) 주간/야간 기준.
HIGH1_DEFAULT_HOURS = {'day': '09:00~16:00', 'grooming': '16:00~18:00', 'night': '18:00~22:00'}


def extract_labeled_hours(text):
    hours = {}
    for pattern, key in (
        (r'새벽\s*[:：]?\s*(\d{1,2}:\d{2})\s*[~-]\s*(\d{1,2}:\d{2})', 'dawn'),
        (r'주간\s*[:：]?\s*(\d{1,2}:\d{2})\s*[~-]\s*(\d{1,2}:\d{2})', 'day'),
        (r'정설(?:시간)?\s*[:：(\s]*(\d{1,2}:\d{2})\s*[~-]\s*(\d{1,2}:\d{2})', 'grooming'),
        (r'야간\s*[:：]?\s*(\d{1,2}:\d{2})\s*[~-]\s*(\d{1,2}:\d{2})', 'night'),
        (r'(?:심야|백야)\s*[:：]?\s*(\d{1,2}:\d{2})\s*[~-]\s*(\d{1,2}:\d{2})', 'late'),
    ):
        match = re.search(pattern, text or '')
        if match:
            hours[key] = format_range(match.group(1), match.group(2))
    return hours


def parse_high1(html, lift_html=None):
    page = soup(html)
    out, group = [], None
    for row in page.select('table.p-table tbody tr'):
        cells = row.find_all('td')
        if not cells:
            continue
        if cells[0].has_attr('rowspan'):
            group = clean(cells[0].get_text(' '))
            cells = cells[1:]
        if len(cells) < 4:
            continue
        day_text, night_text = cells[1].get_text(strip=True), cells[2].get_text(strip=True)
        sessions = {'day': day_text == 'OPEN', 'night': night_text == 'OPEN'}
        grooming = bool(GROOMING_RE.search(f'{day_text} {night_text}'))
        out.append(item(f'{group} {cells[0].get_text(strip=True)}', sessions, cells[3].get_text(), grooming=grooming))

    lifts = []
    lift_page = soup(lift_html) if lift_html else None
    if lift_page:
        category = ''
        for row in lift_page.select('table.table tbody tr'):
            headers = row.find_all('th')
            cells = row.find_all('td')
            if not headers or len(cells) < 6:
                continue
            if len(headers) >= 2:
                category = clean(headers[0].get_text(' '))
            raw_name = re.sub(r'\s*\([^)]*\)\s*', '', clean(headers[-1].get_text(' ')))
            name = f'{raw_name} 곤돌라' if ('곤돌라' in category or '케이블카' in category) and '곤돌라' not in raw_name else raw_name
            day_text, night_text = cells[4].get_text(strip=True), cells[5].get_text(strip=True)
            sessions = {'day': day_text == 'OPEN', 'night': night_text == 'OPEN'}
            grooming = bool(GROOMING_RE.search(f'{day_text} {night_text}'))
            lifts.append(item(name, sessions, grooming=grooming))

    hours = dict(HIGH1_DEFAULT_HOURS)
    for doc in (page, lift_page):
        if doc:
            hours.update(extract_labeled_hours(clean(doc.get_text(' '))))
    result = {'slopes': out, 'hours': finalize_hours(hours)}
    if lifts:
        result['lifts'] = lifts
    return result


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
    hours = {}
    for li in page.select('ul.commentList li'):
        line = clean(li.get_text(' '))
        if '슬 로 프' in line or '슬로프' in line:
            am = re.search(r'오전\)\s*(\d{1,2}:\d{2})\s*[~-]\s*(\d{1,2}:\d{2})', line)
            pm = re.search(r'오후\)\s*(\d{1,2}:\d{2})\s*[~-]\s*(\d{1,2}:\d{2})', line)
            if am and pm:
                hours['day'] = format_range(am.group(1), pm.group(2))
            elif am:
                hours['day'] = format_range(am.group(1), am.group(2))
            night = re.search(r'야간\s*(\d{1,2}:\d{2})\s*[~-]\s*(\d{1,2}:\d{2})', line)
            if night:
                hours['night'] = format_range(night.group(1), night.group(2))
    result = {'slopes': out}
    hours = finalize_hours(hours)
    if hours:
        result['hours'] = hours
    return result


# 휘닉스: JSON with one row per slope and open session; a slope with no open session has a single bare row.
# Lifts come from /api/snowpark/lift keyed by liftCd; active schedules carry a non-empty liftOpenYn value.
PHOENIX_DEFAULT_HOURS = {'day': '09:00~16:00', 'grooming': '16:00~18:00', 'night': '18:00~22:00'}
PHOENIX_LIFTS = (
    ('13', '펭귄', '초급'),
    ('15', '스패로우', '초급'),
    ('11', '도도', '초급'),
    ('14', '호크', '초/중급'),
    ('21', '도브', '중급'),
    ('12', '팔콘', '중상급'),
    ('22', '이글', '중상급'),
    ('31', '곤돌라', '중상급'),
    ('23', '콘돌', '중상급'),
)


def parse_phoenix(rows, lift_rows=None):
    slopes, hours = {}, {}
    for row in rows:
        entry = slopes.setdefault(row['slopeNm'], {'level': row.get('dfflyNm'), 'sessions': {'day': False, 'night': False}})
        session = {'주간': 'day', '야간': 'night', '심야': 'late'}.get(row.get('slopeOpenDivNm'))
        if session:
            entry['sessions'][session] = row.get('slopeOpenYn') == 'Y'
            rng = find_range(row.get('slopeOpenTime'))
            if rng and session not in hours:
                hours[session] = rng

    lifts = []
    if lift_rows:
        by_code = {}
        for row in lift_rows:
            state = clean(row.get('liftOpenYn'))
            if not state:
                continue
            code = str(row.get('liftCd') or '')
            slot = 'day' if row.get('timeDiv') == 'D' else 'night'
            info = by_code.setdefault(code, {'sessions': {'day': False, 'night': False}, 'grooming': False, 'notes': []})
            if GROOMING_RE.search(state) or '점검' in state:
                info['grooming'] = True
                if state not in info['notes']:
                    info['notes'].append(state)
            else:
                info['sessions'][slot] = True
                rng = find_range(state)
                if rng and slot not in hours:
                    hours[slot] = rng
        for code, name, level in PHOENIX_LIFTS:
            info = by_code.get(code)
            sessions = info['sessions'] if info else {'day': False, 'night': False}
            note = ', '.join(info['notes']) if info and info['notes'] else None
            lifts.append(item(name, sessions, level, note=note, grooming=bool(info and info['grooming'])))

    merged_hours = dict(PHOENIX_DEFAULT_HOURS)
    merged_hours.update(hours)
    result = {'slopes': [item(name, entry['sessions'], entry['level']) for name, entry in slopes.items()],
              'hours': finalize_hours(merged_hours)}
    if lifts:
        result['lifts'] = lifts
    return result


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
    out, hours = [], {}
    for row in slopes:
        if not hours.get('day'):
            hours['day'] = format_range(row.get('aftnStrt'), row.get('aftnEnd'))
        if not hours.get('night'):
            hours['night'] = format_range(row.get('mngtStrt'), row.get('mngtEnd'))
        if not hours.get('late') and row.get('angt') == 'Y':
            hours['late'] = format_range(row.get('angtStrt'), row.get('angtEnd'))
        code = row['dtlTp']
        if code not in WELLI_LEVELS:  # The site hides codes it has no name for (E+, Z1).
            continue
        name = 'A1 (펀파크)' if code == 'A1' else code
        note = row.get('rmrk')
        out.append(item(name, welli_sessions(row), WELLI_LEVELS[code], note, WELLI_ZONES.get(code[0]),
                        grooming=bool(GROOMING_RE.search(note or ''))))
    lift_out = [item(WELLI_LIFTS.get(row['dtlTp'], row['dtlTp']), welli_sessions(row), note=row.get('rmrk')) for row in lifts]
    result = {'slopes': out, 'lifts': lift_out}
    hours = finalize_hours(hours)
    if hours:
        result['hours'] = hours
    return result


# 무주: lists with five session cells (새벽, 오전, 오후, 야간, 자정); an open cell has class "on".
def parse_muju(html):
    page = soup(html)
    hours = {}
    text = clean(page.get_text(' '))
    for label, key in (('새벽', 'dawn'), ('주간', 'day'), ('야간', 'night'), ('자정', 'late')):
        match = re.search(rf'{label}\s*(\d{{1,2}}:\d{{2}})\s*[~-]\s*(\d{{1,2}}:\d{{2}})', text)
        if match:
            hours[key] = format_range(match.group(1), match.group(2))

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
    result = {'slopes': block(page.select_one('#slope')), 'lifts': block(page.select_one('#lift'))}
    hours = finalize_hours(hours)
    if hours:
        result['hours'] = hours
    return result


# 비발디파크: per-course entries line up with the day, night and late-night time zones in order.
def parse_vivaldi(data):
    body = data.get('body') or {}
    zones = body.get('dateTimezoneList') or []
    zone_map = {'DAY': 'day', 'NIGHT': 'night', 'ALL_NIGHT': 'late'}
    keys = [zone_map.get(zone.get('statusTimezoneCd')) for zone in zones]
    hours = {}
    for key, zone in zip(keys, zones):
        if not key:
            continue
        # Inactive ALL_NIGHT rows carry placeholder daytime hours (0900~1800) on off-peak days.
        if key == 'late' and zone.get('openYn') != 'Y':
            continue
        rng = format_range(zone.get('bgnTime'), zone.get('endTime'))
        if rng:
            hours[key] = rng
    out = []
    for course in (zones[0].get('courseList') or []) if zones else []:
        sessions = {}
        grooming = False
        for key, state in zip(keys, course.get('dateCourseTimezoneList') or []):
            if key:
                sessions[key] = state.get('openCd') == 'OPEN'
                if GROOMING_RE.search(state.get('openCdNm') or ''):
                    grooming = True
        out.append(item(course['courseNm'], sessions, course.get('courseCdNm'), grooming=grooming))
    result = {'slopes': out}
    hours = finalize_hours(hours)
    if hours:
        result['hours'] = hours
    return result


# 엘리시안 강촌: JSON rows with "1"/"0" flags per session.
# Session hours match the official skiSlopStatusModal table headers on elysian.co.kr/about-gangchon/ski.
ELYSIAN_KEY = '7Ji067mE64OQIOuCmOyLnOuCmOuniA=='  # The public key the official site's own script sends.
ELYSIAN_HOURS = {
    'day': '09:00~17:00',
    'grooming': '17:00~18:30',
    'night': '18:30~22:00',
    'late': '22:00~00:00',
    'dawn': '00:00~03:00',
}


def parse_elysian(data):
    return {
        'slopes': [item(row['SLOPE'], {'dawn': row.get('EARLY_DAWN') == '1', 'day': row.get('WEEKLY') == '1',
                                       'night': row.get('NIGHT_TIME') == '1', 'late': row.get('LATE_AT_NIGHT') == '1'},
                        row.get('DIVISION'))
                   for row in data.get('data') or []],
        'hours': finalize_hours(ELYSIAN_HOURS),
    }


# 곤지암: a slope table with Open/Close text per session and a one-row lift table.
# Live ski hours are published on /funny/operatingHours.dev once open; fallback matches official 26/27 schedule.
KONJIAM_DEFAULT_HOURS = {
    'day': '09:00~18:00',
    'grooming': '17:00~19:00',
    'night': '18:00~22:00',
    'late': '22:00~01:00',
}


def parse_konjiam_hours(hours_html):
    if not hours_html:
        return {}
    page = soup(hours_html)
    for row in page.select('table tr'):
        cells = [clean(cell.get_text(' ')) for cell in row.find_all(['th', 'td'])]
        if len(cells) < 2:
            continue
        facility, schedule = cells[0], cells[1]
        if not re.search(r'스키장|슬로프|리프트', facility) or re.search(r'눈썰매|렌탈|스쿨|샵|락커|보관|의무|휴게', facility):
            continue
        if '미운영' in schedule:
            continue
        extracted = extract_labeled_hours(schedule)
        if extracted:
            return extracted
    return {}


def parse_konjiam(html, hours_html=None):
    tables = soup(html).select('table.chart-a1')
    slopes = []
    for row in tables[0].find_all('tr')[1:]:
        cells = [cell.get_text(strip=True) for cell in row.find_all(['th', 'td'])]
        if len(cells) < 5:
            continue
        grooming = any(GROOMING_RE.search(cell) for cell in cells[2:5])
        slopes.append(item(cells[0], {'day': cells[2].lower() == 'open', 'night': cells[3].lower() == 'open',
                                      'late': cells[4].lower() == 'open'}, cells[1], grooming=grooming))
    lifts = []
    if len(tables) > 1:
        rows = tables[1].find_all('tr')
        names = [cell.get_text(strip=True) for cell in rows[0].find_all(['th', 'td'])][1:]
        states = [cell.get_text(strip=True) for cell in rows[1].find_all(['th', 'td'])][1:] if len(rows) > 1 else []
        lifts = [item(name, {'day': state.lower() == 'open'}) for name, state in zip(names, states)]
    hours = dict(KONJIAM_DEFAULT_HOURS)
    hours.update(parse_konjiam_hours(hours_html))
    return {'slopes': slopes, 'lifts': lifts, 'hours': finalize_hours(hours)}


# 지산: one column per slope, one row per session, status as an icon image.
def parse_jisan(html):
    hours = {}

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
                header_text = cells[0].get_text(' ', strip=True)
                key = {'주간': 'day', '야간': 'night', '심야': 'late'}.get(header_text.split('(')[0].strip())
                image = cells[index + 1].img
                if key:
                    if key not in hours:
                        hours[key] = find_range(header_text)
                    sessions[key] = bool(image) and image.get('src', '').endswith('slope_open.png')
            # Jisan numbers most slopes ("1-1", "3(어린이 전용)"), which reads better with a noun in front.
            label = f'슬로프 {name}' if with_level and name[:1].isdigit() else name
            out.append(item(label, sessions, levels[index] if index < len(levels) else None))
        return out
    tables = soup(html).select('table.slope_table')
    result = {'slopes': table(tables[0], True), 'lifts': table(tables[1], False) if len(tables) > 1 else []}
    hours = finalize_hours(hours)
    if hours:
        result['hours'] = hours
    return result


# 오크밸리: JSON grouped by level; open1/2 are morning/afternoon (day), open3 is grooming (정설시간),
# open4 is night, and open5 is extended night (late). Each slope also has its own `open` flag.
def parse_oakvalley(data):
    data = data['data']
    hours = {}
    day_start = data.get('startTime1') if data.get('open1') else data.get('startTime2')
    day_end = data.get('endTime2') if data.get('open2') else data.get('endTime1')
    if data.get('open1') or data.get('open2'):
        hours['day'] = format_range(day_start, day_end)
    if data.get('open3'):
        hours['grooming'] = format_range(data.get('startTime3'), data.get('endTime3'))
    if data.get('open4'):
        hours['night'] = format_range(data.get('startTime4'), data.get('endTime4'))
    if data.get('open5'):
        hours['late'] = format_range(data.get('startTime5'), data.get('endTime5'))
    slopes = [item(entry['name'], {'day': entry.get('open1') or entry.get('open2'), 'night': entry.get('open4'),
                                   'late': entry.get('open5')}, group.get('levelCategoryValue'),
                   is_open=bool(entry.get('open')) or any(entry.get(f'open{index}') for index in (1, 2, 4, 5)),
                   grooming=bool(entry.get('open3')))
              for group in data.get('groups') or [] for entry in group.get('items') or []]
    result = {'slopes': slopes, 'note': clean(data.get('description'))}
    hours = finalize_hours(hours)
    if hours:
        result['hours'] = hours
    return result


def fetch(resort, now):
    today = now.date()
    if resort == 'mona':
        return parse_mona(html_of(get('https://www.yongpyong.co.kr/kor/skiNboard/slope/openStatusBoard.do')))
    if resort == 'alpensia':
        return parse_alpensia(html_of(get('https://m.alpensia.com/ski/slope-now.do?lang=ko')), today)
    if resort == 'high1':
        slopes_html = html_of(get('https://www.high1.com/ski/slopeView.do?key=748&mode=p'))
        try:
            lift_html = html_of(get('https://www.high1.com/ski/slopeView.do?key=749&mode=g'))
        except requests.RequestException:
            lift_html = None
        return parse_high1(slopes_html, lift_html)
    if resort == 'o2resort':
        return parse_o2resort(html_of(get('https://www.o2resort.com/SKI/slopeOpen.jsp')))
    if resort == 'phoenix':
        headers = {'Accept': 'application/json', 'Referer': 'https://phoenixhnr.co.kr/static/pyeongchang/snowpark/slope-lift?tabId=2'}
        slope_rows = get('https://phoenixhnr.co.kr/api/snowpark/slope', headers=headers).json()
        try:
            lift_rows = get('https://phoenixhnr.co.kr/api/snowpark/lift', headers=headers).json()
        except (requests.RequestException, ValueError):
            lift_rows = None
        return parse_phoenix(slope_rows, lift_rows)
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
        slopes_html = html_of(get('https://www.konjiamresort.co.kr/ski/slopeOpenClose.dev'))
        try:
            hours_html = html_of(get('https://www.konjiamresort.co.kr/funny/operatingHours.dev'))
        except requests.RequestException:
            hours_html = None
        return parse_konjiam(slopes_html, hours_html)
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
