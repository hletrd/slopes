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

    def test_a_hand_traced_lot_widens_the_map_however_far_it_lies(self):
        from PIL import Image
        traced = {'pine': {'only': True, 'runs': [{'id': 1, 'name': 'A', 'points': [[37.0, 127.0], [37.01, 127.0]]}]}}
        east = 1 / (111_320 * math.cos(math.radians(37.0)))
        lot = [[37.004, 127.0 + 900 * east], [37.004, 127.0 + 960 * east], [37.0045, 127.0 + 960 * east], [37.004, 127.0 + 900 * east]]

        def terrain(bounds, zoom, cache):
            (x0, y0), (x1, y1) = maps.mercator(bounds[2], bounds[1], zoom), maps.mercator(bounds[0], bounds[3], zoom)
            return Image.new('RGB', (math.ceil(x1) - math.floor(x0), math.ceil(y1) - math.floor(y0)), (128, 0, 0)), (math.floor(x0), math.floor(y0))
        original = maps.terrain
        maps.terrain = terrain
        try:
            focus = {}
            for flag in (False, True):
                around = {'pine': {'parking': [{'points': lot, **({'traced': True} if flag else {})}]}}
                sources = maps.Sources({'pine': [(37.0, 127.0)]}, {'pine': 'Pine'}, {}, traced, {}, {}, around, {}, {})
                _, data = maps.build('pine', sources, None)
                focus[flag] = data['focus']
                self.assertNotIn('traced', data['parking'][0])
        finally:
            maps.terrain = original
        # 900 m east is beyond the reach of an ordinary lot, which leaves the map as it is.
        lot_x = maps.mercator(37.004, 127.0 + 960 * east, data['zoom'])[0] - data['origin'][0]
        self.assertLess(focus[False][2], lot_x)
        self.assertGreater(focus[True][2], lot_x)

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

    def test_a_hand_traced_lot_stays_however_far_and_replaces_the_osm_lot_under_it(self):
        run = {'id': 1, 'coords': [(37.0, 127.0), (37.005, 127.0)], 'area': False}
        east = 1 / (111_320 * math.cos(math.radians(37.0)))

        def square(metres_east, side):
            west = 127.0 + metres_east * east
            north = 37.002 + side / 111_320
            return [(37.002, west), (37.002, west + side * east), (north, west + side * east), (north, west), (37.002, west)]
        far, near = square(900, 60), square(100, 60)
        ways = [({'amenity': 'parking'}, near), ({'amenity': 'parking'}, square(105, 50)), ({'amenity': 'parking'}, square(300, 40))]
        parking = self.fs.surroundings([run], [], {}, [], [], ways, [{'outline': [list(p) for p in far]}, {'outline': [list(p) for p in near]}])['parking']
        # Both traced lots, the far one beyond any reach, and the OSM lot 300 m off; the OSM lots under the near one go.
        self.assertEqual(len(parking), 3)
        self.assertEqual([lot.get('traced', False) for lot in parking], [True, True, False])
        self.assertGreater(min(lon for _, lon in parking[0]['points']), 127.0 + 899 * east)
        self.assertGreater(min(lon for _, lon in parking[2]['points']), 127.0 + 299 * east)
        # A neighbour's lot counts inside the box, a resort's own wherever it lies.
        lots = [('other', {'outline': far}), ('other', {'outline': [(38.0, 128.0)] * 4}), ('pine', {'outline': [(38.0, 128.0)] * 4})]
        self.assertEqual(self.fs.lots_within(lots, 'pine', (36.9, 126.9, 37.1, 127.1)), [lots[0][1], lots[2][1]])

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
