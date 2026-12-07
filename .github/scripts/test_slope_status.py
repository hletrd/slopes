import datetime
import importlib.util
import json
import pathlib
import unittest

spec = importlib.util.spec_from_file_location('slope_status', pathlib.Path(__file__).with_name('slope_status.py'))
status = importlib.util.module_from_spec(spec)
spec.loader.exec_module(status)
FIXTURES = pathlib.Path(__file__).with_name('fixtures') / 'slope_status'
NOW = datetime.datetime(2026, 12, 5, 19, 30, tzinfo=status.KST)


def text(name):
    return (FIXTURES / name).read_text(encoding='utf-8')


def data(name):
    return json.loads(text(name))


def opened(entries):
    return [entry['name'] for entry in entries if entry['open']]


class ParserTests(unittest.TestCase):
    """Each fixture is a trimmed copy of the official page or API response captured on 2026-12-05."""

    def test_mona_reads_slopes_and_lifts_with_remarks(self):
        result = status.parse_mona(text('mona.html'))
        self.assertEqual(len(result['slopes']), 21)
        self.assertEqual(opened(result['slopes']), ['옐로우', '핑크', '뉴레드', '레드'])
        self.assertEqual(result['slopes'][0], {'name': '옐로우', 'open': True, 'sessions': {'day': True, 'night': True}, 'level': '초급'})
        self.assertEqual(result['hours'], {'day': '08:30~16:30', 'grooming': '16:30~18:00', 'night': '18:00~22:00'})
        self.assertEqual({entry['name']: entry.get('note') for entry in result['slopes']}['실버'], '미운영')
        self.assertIn('발왕산케이블카(8인승)', opened(result['lifts']))

    def test_alpensia_compares_season_ranges_with_the_korean_date(self):
        result = status.parse_alpensia(text('alpensia.html'), NOW.date())
        self.assertTrue(result['scheduled'])
        self.assertEqual(opened(result['slopes']), ['알파'])
        self.assertEqual(result['slopes'][0]['sessions'], {'day': True, 'night': False})
        before = status.parse_alpensia(text('alpensia.html'), datetime.date(2026, 11, 1))
        self.assertEqual(opened(before['slopes']), [])

    def test_high1_carries_the_group_name_across_rowspans(self):
        result = status.parse_high1(text('high1.html'))
        self.assertEqual(len(result['slopes']), 19)
        self.assertEqual(opened(result['slopes']), ['제우스 (Zeus) Ⅲ-1', '아폴로 (Apollo) Ⅵ', '아테나 (Athena) Ⅲ'])
        self.assertEqual(result['hours'], {'day': '09:00~16:00', 'grooming': '16:00~18:00', 'night': '18:00~22:00'})

    def test_high1_parses_lifts_and_gondolas(self):
        lift_html = '''
        <table class="table"><tbody>
          <tr><th rowspan="2">리프트</th><th>주피터(JUPITER)</th><td>6</td><td>950</td><td>약4분</td><td>초급</td><td>OPEN</td><td>CLOSE</td><td></td><td></td></tr>
          <tr><th>헤라(HERA)</th><td>6</td><td>1,221</td><td>약5분</td><td>초급</td><td>CLOSE</td><td>CLOSE</td><td></td><td></td></tr>
          <tr><th rowspan="2">운탄고도케이블카(구.곤돌라)</th><th>밸리(VALLEY)</th><td>8</td><td>1,243</td><td>약6분</td><td>초급</td><td>OPEN</td><td>CLOSE</td><td></td><td></td></tr>
          <tr><th>팰리스(PALACE)</th><td>8</td><td>2,523</td><td>약10분</td><td>초급</td><td>OPEN</td><td>OPEN</td><td></td><td></td></tr>
        </tbody></table>'''
        result = status.parse_high1(text('high1.html'), lift_html)
        self.assertEqual([entry['name'] for entry in result['lifts']], ['주피터', '헤라', '밸리 곤돌라', '팰리스 곤돌라'])
        self.assertEqual(opened(result['lifts']), ['주피터', '밸리 곤돌라', '팰리스 곤돌라'])
        self.assertEqual(result['lifts'][-1]['sessions'], {'day': True, 'night': True})

    def test_o2resort_pairs_names_with_icons_by_row(self):
        result = status.parse_o2resort(text('o2resort.html'))
        self.assertEqual(len(result['slopes']), 15)
        self.assertEqual(opened(result['slopes']), ['드림1 (DREAM1)', '글로리2 (GLORY2)'])

    def test_o2resort_rejects_tables_that_drift_apart(self):
        html = text('o2resort.html').replace('<tr', '<tr><td>extra</td></tr><tr', 1)
        with self.assertRaises(ValueError):
            status.parse_o2resort(html)

    def test_phoenix_merges_session_rows_per_slope(self):
        result = status.parse_phoenix(data('phoenix.json'))
        self.assertEqual(len(result['slopes']), 17)
        self.assertEqual(opened(result['slopes']), ['스패로우', '도도(강습전용)', '호크', '챔피온'])
        self.assertEqual(result['slopes'][0]['sessions'], {'day': True, 'night': True})

    def test_phoenix_parses_live_lifts_and_maintenance(self):
        lift_rows = [
            {'timeDiv': 'D', 'liftCd': '11', 'liftOpenDivNm': '09:00-16:00', 'liftOpenYn': '09:00-16:00'},
            {'timeDiv': 'D', 'liftCd': '14', 'liftOpenDivNm': '09:00-16:00', 'liftOpenYn': '09:00-16:00'},
            {'timeDiv': 'E', 'liftCd': '14', 'liftOpenDivNm': '18:00-22:00', 'liftOpenYn': '18:00-22:00'},
            {'timeDiv': 'D', 'liftCd': '31', 'liftOpenDivNm': '점검중', 'liftOpenYn': '점검중'},
            {'timeDiv': 'D', 'liftCd': '13', 'liftOpenDivNm': '09:00-14:30'},
        ]
        result = status.parse_phoenix(data('phoenix.json'), lift_rows)
        self.assertEqual(len(result['lifts']), 9)
        self.assertEqual(opened(result['lifts']), ['도도', '호크'])
        by_name = {entry['name']: entry for entry in result['lifts']}
        self.assertEqual(by_name['호크']['sessions'], {'day': True, 'night': True})
        self.assertFalse(by_name['곤돌라']['open'])
        self.assertTrue(by_name['곤돌라']['grooming'])

    def test_wellihilli_names_codes_and_skips_hidden_ones(self):
        result = status.parse_wellihilli(data('wellihilli.json')['data'], data('wellihilli_lift.json')['data'])
        names = [entry['name'] for entry in result['slopes']]
        self.assertEqual(len(names), 19)
        self.assertNotIn('Z1', names)
        self.assertNotIn('E+', names)
        self.assertIn('A1 (펀파크)', names)
        self.assertEqual(opened(result['slopes']), ['D1'])
        self.assertEqual(result['slopes'][names.index('D1')]['group'], '델타')
        self.assertEqual(opened(result['lifts']), ['곤돌라', '델타'])

    def test_muju_folds_morning_and_afternoon_into_day(self):
        result = status.parse_muju(text('muju.html'))
        self.assertEqual(len(result['slopes']), 25)
        self.assertEqual(opened(result['slopes']), ['스피츠하단', '커넥션'])
        self.assertEqual(result['slopes'][5 - 1]['sessions'], {'dawn': False, 'day': True, 'night': False, 'late': False})
        self.assertEqual(opened(result['lifts']), ['쌍쌍', '에코'])

    def test_vivaldi_lines_course_entries_up_with_time_zones(self):
        result = status.parse_vivaldi(data('vivaldi.json'))
        self.assertEqual(len(result['slopes']), 11)
        self.assertEqual(opened(result['slopes']), ['발라드', '테크노Ⅰ', '테크노Ⅱ'])
        self.assertEqual(result['slopes'][1]['sessions'], {'day': True, 'night': False, 'late': False})

    def test_elysian_reads_flags(self):
        result = status.parse_elysian(data('elysian.json'))
        self.assertEqual(opened(result['slopes']), ['팬더', '래빗'])
        self.assertEqual(result['hours'], {
            'day': '09:00~17:00', 'grooming': '17:00~18:30',
            'night': '18:30~22:00', 'late': '22:00~00:00', 'dawn': '00:00~03:00',
        })

    def test_konjiam_and_jisan_read_closed_boards(self):
        konjiam = status.parse_konjiam(text('konjiam.html'))
        self.assertEqual((len(konjiam['slopes']), len(konjiam['lifts'])), (9, 5))
        self.assertEqual(konjiam['slopes'][0]['name'], '그램(구 하늬)')
        self.assertEqual(opened(konjiam['slopes']), [])
        self.assertEqual(konjiam['hours'], {
            'day': '09:00~18:00', 'grooming': '17:00~19:00', 'night': '18:00~22:00', 'late': '22:00~01:00',
        })
        live_hours_html = '''
        <table><tr><td>스키장 (슬로프/리프트)</td><td>주간 08:00~17:00 / 정설 17:00~18:30 / 야간 18:30~22:00 / 백야 22:00~02:00</td></tr></table>'''
        konjiam_live = status.parse_konjiam(text('konjiam.html'), live_hours_html)
        self.assertEqual(konjiam_live['hours'], {
            'day': '08:00~17:00', 'grooming': '17:00~18:30', 'night': '18:30~22:00', 'late': '22:00~02:00',
        })
        jisan = status.parse_jisan(text('jisan.html'))
        self.assertEqual((len(jisan['slopes']), len(jisan['lifts'])), (8, 6))
        self.assertEqual(jisan['slopes'][0]['name'], '슬로프 1-1')
        self.assertEqual(jisan['lifts'][0]['name'], '썬키드')

    def test_jisan_open_icon_marks_the_session(self):
        html = text('jisan.html').replace('slope_close.png', 'slope_open.png', 1)
        self.assertEqual(opened(status.parse_jisan(html)['slopes']), ['슬로프 1-1'])

    def test_oakvalley_honours_the_per_slope_open_flag(self):
        result = status.parse_oakvalley(data('oakvalley.json'))
        self.assertEqual(len(result['slopes']), 6)
        # F and G are open with every session flag off at this hour; I is open in a day session.
        self.assertEqual(opened(result['slopes']), ['I', 'F', 'G'])
        self.assertEqual(result['slopes'][0]['sessions'], {'day': True, 'night': False, 'late': False})
        # open3 is grooming time (정설시간), not night.
        sample = json.loads(text('oakvalley.json'))
        sample['data']['groups'][0]['items'][0].update(open=False, open1=False, open2=False, open3=True, open4=False, open5=False)
        grooming_only = status.parse_oakvalley(sample)
        self.assertFalse(grooming_only['slopes'][0]['open'])
        self.assertFalse(grooming_only['slopes'][0]['sessions']['night'])
        self.assertTrue(grooming_only['slopes'][0]['grooming'])
        self.assertEqual(result['hours'], {'day': '09:00~17:00', 'grooming': '17:00~18:30', 'night': '18:30~22:00', 'late': '18:30~23:00'})

    def test_operating_hours_and_grooming_are_extracted(self):
        self.assertEqual(status.parse_alpensia(text('alpensia.html'), NOW.date())['hours'],
                         {'day': '09:00~17:00', 'grooming': '17:00~18:30', 'night': '18:30~21:30'})
        self.assertEqual(status.parse_phoenix(data('phoenix.json'))['hours'],
                         {'day': '09:00~16:00', 'grooming': '16:00~18:00', 'night': '18:00~22:00'})
        self.assertEqual(status.parse_muju(text('muju.html'))['hours'],
                         {'dawn': '07:00~09:00', 'day': '09:00~16:00', 'grooming': '16:00~18:00', 'night': '18:00~22:00', 'late': '22:00~24:00'})
        self.assertEqual(status.parse_jisan(text('jisan.html'))['hours'],
                         {'day': '09:00~17:00', 'grooming': '17:00~18:30', 'night': '18:30~24:00', 'late': '24:00~02:00'})


class CollectTests(unittest.TestCase):
    def test_a_failing_resort_keeps_its_last_good_data(self):
        previous = {'resorts': {'mona': {'ok': True, 'updatedAt': 'earlier', 'slopes': [{'name': '레드', 'open': True, 'sessions': {}}]}}}

        def fetcher(resort, now):
            if resort == 'mona':
                raise ConnectionError('timed out')
            return {'slopes': [{'name': 'A', 'open': False, 'sessions': {}}]}
        result = status.collect(previous, NOW, ('mona', 'high1'), fetcher)
        self.assertFalse(result['resorts']['mona']['ok'])
        self.assertEqual(result['resorts']['mona']['updatedAt'], 'earlier')
        self.assertEqual(result['resorts']['mona']['slopes'][0]['name'], '레드')
        self.assertIn('timed out', result['resorts']['mona']['error'])
        self.assertTrue(result['resorts']['high1']['ok'])
        self.assertEqual(result['resorts']['high1']['updatedAt'], NOW.isoformat(timespec='seconds'))

    def test_a_malformed_previous_file_is_ignored(self):
        for previous in ([], None, {'resorts': []}, {'resorts': {'mona': 'broken'}}):
            result = status.collect(previous, NOW, ('mona',), lambda resort, now: (_ for _ in ()).throw(ValueError('down')))
            self.assertFalse(result['resorts']['mona']['ok'])

    def test_an_empty_parse_counts_as_a_failure(self):
        result = status.collect({}, NOW, ('mona',), lambda resort, now: {'slopes': []})
        self.assertFalse(result['resorts']['mona']['ok'])


if __name__ == '__main__':
    unittest.main()
