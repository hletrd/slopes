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


if __name__ == '__main__':
    unittest.main()
