import importlib.util
import pathlib
import unittest

import numpy as np

spec = importlib.util.spec_from_file_location('imagery', pathlib.Path(__file__).with_name('build_slope_imagery.py'))
imagery = importlib.util.module_from_spec(spec)
spec.loader.exec_module(imagery)


class ImageryTests(unittest.TestCase):
    def test_crop_spans_the_grid_pixel_centres(self):
        meta = {'zoom': 13, 'origin': [100, 200], 'width': 4, 'height': 3}
        self.assertEqual(imagery.crop_box(meta), (201, 401, 207, 405))

    def test_flat_ground_sees_the_whole_sky_and_a_pit_less(self):
        flat = np.zeros((40, 40))
        self.assertTrue(np.allclose(imagery.ambient_occlusion(flat, 15), 1))
        pit = np.full((40, 40), 100.0)
        pit[20, 20] = 0
        ao = imagery.ambient_occlusion(pit, 15)
        self.assertLess(ao[20, 20], 0.2)
        self.assertGreater(ao[5, 5], 0.95)

    def test_credit_is_added_once(self):
        once = imagery.with_credit('© OpenStreetMap contributors')
        self.assertEqual(imagery.with_credit(once), once)
        self.assertTrue(once.endswith(imagery.CREDIT))


if __name__ == '__main__':
    unittest.main()
