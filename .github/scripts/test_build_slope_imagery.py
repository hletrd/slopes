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

    def test_credit_is_added_once_and_replaces_eox(self):
        once = imagery.with_credit('© OpenStreetMap contributors | ' + imagery.OLD_CREDITS[0])
        self.assertEqual(once, '© OpenStreetMap contributors | ' + imagery.CREDIT)
        self.assertEqual(imagery.with_credit(once), once)

    def test_flat_ground_keeps_its_colour_and_shaded_slopes_brighten(self):
        normals = np.zeros((3, 2, 2))
        normals[2] = 1
        flat = np.full((3, 2, 2), 80.0)
        self.assertTrue(np.allclose(imagery.flatten_light(flat.copy(), normals, 160, 35), 80))
        # A north-facing slope with half the light of a south-facing one comes out closer to it.
        tilt = np.radians(30)
        normals = np.array([[[0, 0], [0, 0]], [[np.sin(tilt), -np.sin(tilt)], [np.sin(tilt), -np.sin(tilt)]],
                            [[np.cos(tilt)] * 2] * 2])
        sun = np.array([0, -np.cos(np.radians(35)), np.sin(np.radians(35))])   # Toward the sun, due south.
        light = np.tensordot(sun, normals, axes=1)
        colour = np.stack([20 + 100 * light] * 3)
        flattened = imagery.flatten_light(colour.copy(), normals, 180, 35)
        self.assertLess(np.ptp(flattened[0]), np.ptp(colour[0]) * 0.5)


if __name__ == '__main__':
    unittest.main()
