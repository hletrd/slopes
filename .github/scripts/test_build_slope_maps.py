import importlib.util
import math
import pathlib
import unittest

spec = importlib.util.spec_from_file_location('maps', pathlib.Path(__file__).with_name('build_slope_maps.py'))
maps = importlib.util.module_from_spec(spec)
spec.loader.exec_module(maps)


class GeometryTests(unittest.TestCase):
    def test_mercator_matches_the_tile_grid(self):
        # Yongpyong lies in Terrarium tile 13/7023/3170.
        x, y = maps.mercator(37.62, 128.67, 13)
        self.assertEqual((int(x // 256), int(y // 256)), (7023, 3170))

    def test_simplify_drops_collinear_points_but_keeps_corners(self):
        line = [(0, 0), (1, 0.01), (2, 0), (3, 0), (3, 3)]
        self.assertEqual(maps.simplify(line, 0.35), [(0, 0), (3, 0), (3, 3)])

    def test_simplify_preserves_closed_polygon_rings(self):
        ring = [(0, 0), (5, 0), (10, 0), (10, 5), (10, 10), (5, 10), (0, 10), (0, 5), (0, 0)]
        simplified = maps.simplify(ring, 0.35)
        self.assertEqual(simplified[0], simplified[-1])
        self.assertEqual(simplified, [(0, 0), (10, 0), (10, 10), (0, 10), (0, 0)])

    def test_neighbouring_resorts_split_by_their_own_points(self):
        resorts = {'mona': [(37.6445, 128.6799)], 'alpensia': [(37.6569, 128.6723)]}
        owner, distance = maps.nearest_resort([(37.6440, 128.6801), (37.6430, 128.6810)], resorts)
        self.assertEqual(owner, 'mona')
        self.assertLess(distance, 100)

    def test_distance_is_in_metres(self):
        self.assertTrue(math.isclose(maps.distance_m((37.0, 128.0), (37.01, 128.0)), 1113.2, rel_tol=0.01))

    def test_traced_runs_replace_dropped_osm_ways(self):
        traced = {'pine': {'only': True, 'runs': [{'id': 1, 'name': 'A', 'points': [[37.0, 127.0], [37.001, 127.0]]}],
                           'lifts': [{'id': 2, 'name': 'B', 'points': [[37.001, 127.0], [37.0, 127.0]]}]}}
        sources = maps.Sources({'pine': [(37.0, 127.0)]}, {'pine': 'Pine'}, {}, traced, {}, {}, {}, {}, {})
        runs, lifts = maps.collect('pine', sources)
        self.assertEqual((runs[0]['coords'], runs[0]['area']), ([(37.0, 127.0), (37.001, 127.0)], False))
        self.assertEqual(lifts[0]['type'], 'chair_lift')
        self.assertFalse(runs[0]['retired'] or lifts[0]['retired'])

    def test_every_run_and_lift_of_a_closed_resort_is_retired(self):
        traced = {'pine': {'only': True, 'runs': [{'id': 1, 'name': 'A', 'points': [[37.0, 127.0], [37.001, 127.0]]}],
                           'lifts': [{'id': 2, 'name': 'B', 'points': [[37.001, 127.0], [37.0, 127.0]]}]}}
        sources = maps.Sources({'pine': [(37.0, 127.0)]}, {'pine': 'Pine'}, {}, traced, {}, {}, {}, {}, {}, frozenset({'pine'}))
        runs, lifts = maps.collect('pine', sources)
        self.assertTrue(runs[0]['retired'] and lifts[0]['retired'])

    def test_a_run_that_never_opened_stays_unopened_and_never_retires(self):
        traced = {'pine': {'only': True, 'runs': [
            {'id': 1, 'name': 'A', 'points': [[37.0, 127.0], [37.001, 127.0]]},
            {'id': 2, 'name': 'Storm', 'unopened': True, 'source': 'a wiki', 'points': [[37.0, 127.001], [37.001, 127.001]]}]}}
        for closed in (frozenset(), frozenset({'pine'})):
            sources = maps.Sources({'pine': [(37.0, 127.0)]}, {'pine': 'Pine'}, {}, traced, {}, {}, {}, {}, {}, closed)
            runs, _ = maps.collect('pine', sources)
            storm = next(run for run in runs if run['id'] == 2)
            self.assertTrue(storm['unopened'])
            self.assertFalse(storm['retired'])
            self.assertEqual(next(run for run in runs if run['id'] == 1)['retired'], bool(closed))

    def test_only_the_hand_list_retires_runs_at_an_open_resort(self):
        way = lambda way_id, tags: {'id': way_id, 'tags': tags, 'geometry': [{'lat': 37.0, 'lon': 127.0}, {'lat': 37.001, 'lon': 127.0}]}
        elements = [
            way(1, {'piste:type': 'downhill', 'name': 'open'}),
            way(2, {'piste:type': 'downhill', 'disused': 'yes'}),
            way(3, {'abandoned:piste:type': 'downhill'}),
            way(4, {'piste:type': 'downhill'}),
            way(5, {'piste:type': 'downhill', 'disused': 'yes'}),
            way(6, {'disused:aerialway': 'chair_lift'}),
            way(7, {'aerialway': 'chair_lift'}),
        ]
        retired = {'muju': {'retired': {'4': 'source'}, 'active': {'5': 'still runs'}}}
        sources = maps.Sources({'muju': [(37.0, 127.0)]}, {'muju': 'Muju'}, {}, {}, {}, {}, {}, {}, {}, frozenset(), retired)
        original = maps.features_near
        maps.features_near = lambda points: elements
        try:
            runs, lifts = maps.collect('muju', sources)
        finally:
            maps.features_near = original
        self.assertEqual({run['id']: run['retired'] for run in runs}, {1: False, 2: False, 3: False, 4: True, 5: False})
        self.assertEqual({lift['id']: (lift['type'], lift['retired']) for lift in lifts}, {6: ('chair_lift', False), 7: ('chair_lift', False)})


@unittest.skipUnless(importlib.util.find_spec('shapely'), 'fetch_surroundings.py needs shapely')
class SurroundingsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import sys
        sys.modules['build_slope_maps'] = maps
        spec = importlib.util.spec_from_file_location('surroundings', pathlib.Path(__file__).with_name('fetch_surroundings.py'))
        cls.fs = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.fs)

    def test_a_lot_mapped_as_a_multipolygon_is_one_ring(self):
        import tempfile
        xml = '''<osm>
          <node id="1" lat="37.0" lon="127.0"/><node id="2" lat="37.0" lon="127.001"/>
          <node id="3" lat="37.001" lon="127.001"/><node id="4" lat="37.001" lon="127.0"/>
          <way id="10"><nd ref="1"/><nd ref="2"/><nd ref="3"/></way>
          <way id="11"><nd ref="3"/><nd ref="4"/><nd ref="1"/></way>
          <relation id="20"><member type="way" ref="10" role="outer"/><member type="way" ref="11" role="outer"/>
            <tag k="type" v="multipolygon"/><tag k="amenity" v="parking"/></relation>
        </osm>'''
        with tempfile.NamedTemporaryFile('w', suffix='.xml', delete=False) as file:
            file.write(xml)
        lots = [(tags, coords) for tags, coords in self.fs.osm_ways(file.name) if tags.get('amenity') == 'parking']
        pathlib.Path(file.name).unlink()
        self.assertEqual(len(lots), 1)
        self.assertEqual(self.fs.kind_of(lots[0][0], lots[0][1][0] == lots[0][1][-1]), 'parking')
        self.assertEqual(len(set(lots[0][1])), 4)

    def test_large_buildings_reach_farther_than_houses(self):
        from shapely.geometry import box
        run = {'id': 1, 'coords': [(37.0, 127.0), (37.005, 127.0)], 'area': False}
        east = 1 / (111_320 * math.cos(math.radians(37.0)))

        def footprint(metres_east, side):
            west = 127.0 + metres_east * east
            return box(west, 37.002, west + side * east, 37.002 + side / 111_320)
        buildings = [(footprint(400, 10), None, True), (footprint(400, 40), None, True), (footprint(700, 40), None, True)]
        kept = self.fs.surroundings([run], [], {}, [], buildings, [])['buildings']
        self.assertEqual(len(kept), 1)
        self.assertGreater(min(lon for _, lon in kept[0]['points']), 127.0 + 399 * east)


if __name__ == '__main__':
    unittest.main()
