import copy
import importlib.util
import pathlib
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('scraper', pathlib.Path(__file__).with_name('webcam_scraper.py'))
scraper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scraper)


class SourceRefreshTests(unittest.TestCase):
    def test_phoenix_matches_camera_names_without_reordering(self):
        cameras = [{'name': '호크 / 스패로우', 'video': 'old-a'}, {'name': '베이스', 'video': 'old-b'}]
        response = Mock()
        response.json.return_value = [{'vwLoc': '베이스', 'cctvUrlInfo': 'https://example.test/base.m3u8'},
                                      {'vwLoc': '호크/스패로우', 'cctvUrlInfo': 'https://example.test/hawk.m3u8'}]
        with patch.object(scraper.requests, 'get', return_value=response):
            self.assertTrue(scraper.update_phoenix_links(cameras))
        self.assertEqual([c['video'] for c in cameras], ['https://example.test/hawk.m3u8', 'https://example.test/base.m3u8'])

    def test_live_channel_title_matching_preserves_camera_identity(self):
        camera = {'youtube_channel': 'https://youtube.com/channel/example', 'youtube_title': '山頂', 'video': 'old', 'offline': True}
        with patch.object(scraper, 'youtube_live_entries', return_value=[{'id': 'base', 'title': '山麓'}, {'id': 'summit', 'title': '山頂 LIVE'}]):
            self.assertTrue(scraper.update_youtube_link(camera))
        self.assertEqual(camera['video'], 'https://www.youtube.com/watch?v=summit')
        self.assertEqual(camera['video_type'], 'youtube')
        self.assertNotIn('offline', camera)

    def test_no_live_feed_does_not_replace_it_with_an_archived_recording(self):
        camera = {'youtube_channel': 'https://youtube.com/channel/example', 'video': 'previous'}
        before = copy.deepcopy(camera)
        with patch.object(scraper, 'youtube_live_entries', return_value=[]):
            self.assertFalse(scraper.update_youtube_link(camera))
        self.assertEqual(camera, before)

    def test_dead_channel_only_stream_is_marked_offline(self):
        camera = {'youtube_channel': 'https://youtube.com/channel/example', 'video': 'https://www.youtube.com/watch?v=dead0000001', 'video_type': 'youtube'}
        with patch.object(scraper, 'youtube_live_entries', return_value=[]), \
             patch.object(scraper, 'youtube_live_status', return_value='unavailable'):
            self.assertTrue(scraper.update_youtube_link(camera))
        self.assertTrue(camera['offline'])
        # A subsequent run with the same dead stream reports no further change.
        with patch.object(scraper, 'youtube_live_entries', return_value=[]), \
             patch.object(scraper, 'youtube_live_status', return_value='unavailable'):
            self.assertFalse(scraper.update_youtube_link(camera))

    def test_unlisted_player_ids_refresh_from_the_correct_official_player(self):
        camera = {'youtube_page': 'https://resort.test/live', 'youtube_player': 'livecam01', 'video': 'old'}
        response = Mock(text="new YT.Player('livecam02', {videoId: 'wrong000001'}); new YT.Player('livecam01', {videoId: 'correct0001'});")
        with patch.object(scraper.requests, 'get', return_value=response), \
             patch.object(scraper, 'youtube_live_status', return_value='is_live'):
            self.assertTrue(scraper.update_youtube_link(camera))
        self.assertEqual(camera['video'], 'https://www.youtube.com/watch?v=correct0001')

    def test_provider_embedding_restrictions_keep_the_external_link(self):
        camera = {'youtube_channel': 'https://youtube.com/channel/example', 'youtube_embed': False}
        with patch.object(scraper, 'youtube_live_entries', return_value=[{'id': 'live', 'title': 'Live'}]):
            scraper.update_youtube_link(camera)
        self.assertEqual(camera['video_type'], 'link')

    def test_known_retired_video_is_not_restored_from_an_outdated_official_page(self):
        camera = {'youtube_page': 'https://resort.test/live', 'youtube_unavailable_id': 'retired0001',
                  'video': 'https://resort.test/live', 'video_type': 'link'}
        response = Mock(text='<iframe src="https://www.youtube.com/embed/retired0001"></iframe>')
        with patch.object(scraper.requests, 'get', return_value=response):
            self.assertFalse(scraper.update_youtube_link(camera))
        self.assertEqual(camera['video_type'], 'link')

    def test_public_widget_redirect_refreshes_without_downloading_video(self):
        camera = {'youtube_page': 'https://widget.test/embed/camera', 'youtube_redirect': True}
        response = Mock(headers={'Location': 'https://www.youtube.com/embed/current0001?autoplay=1'})
        with patch.object(scraper.requests, 'get', return_value=response) as request, \
             patch.object(scraper, 'youtube_live_status', return_value='is_live'):
            self.assertTrue(scraper.update_youtube_link(camera))
        self.assertEqual(camera['video'], 'https://www.youtube.com/watch?v=current0001')
        self.assertFalse(request.call_args.kwargs['allow_redirects'])
        self.assertTrue(request.call_args.kwargs['stream'])
        response.close.assert_called_once()

    def test_ended_stream_on_an_official_page_falls_back_to_the_page(self):
        camera = {'youtube_page': 'https://resort.test/live', 'link': 'https://resort.test/live',
                  'video': 'https://www.youtube.com/watch?v=previous001', 'video_type': 'youtube'}
        response = Mock(text='<iframe src="https://www.youtube.com/embed/ended000001"></iframe>')
        with patch.object(scraper.requests, 'get', return_value=response), \
             patch.object(scraper, 'youtube_live_status', return_value='unavailable') as status:
            self.assertTrue(scraper.update_youtube_link(camera))
        status.assert_called_once_with('ended000001')
        self.assertEqual((camera['video'], camera['video_type']), ('https://resort.test/live', 'link'))

    def test_ended_page_stream_uses_the_live_stream_on_the_camera_channel(self):
        camera = {'youtube_page': 'https://resort.test/live', 'link': 'https://resort.test/live',
                  'youtube_channel': 'https://youtube.com/channel/example', 'youtube_title': '山頂',
                  'video': 'https://www.youtube.com/watch?v=previous001', 'video_type': 'youtube'}
        response = Mock(text='<iframe src="https://www.youtube.com/embed/ended000001"></iframe>')
        with patch.object(scraper.requests, 'get', return_value=response), \
             patch.object(scraper, 'youtube_live_status', return_value='was_live'), \
             patch.object(scraper, 'youtube_live_entries', return_value=[{'id': 'summit00001', 'title': '山頂 LIVE'}]):
            self.assertTrue(scraper.update_youtube_link(camera))
        self.assertEqual((camera['video'], camera['video_type']), ('https://www.youtube.com/watch?v=summit00001', 'youtube'))

    def test_elysian_is_not_scraped(self):
        resort = {'id': 'elysian', 'links': [{'name': 'cam', 'link': 'https://resort.test/', 'video': 'https://cdn.test/a.m3u8'}]}
        with patch.object(scraper.requests, 'get') as request:
            self.assertFalse(scraper.process_resort(resort, 1))
        request.assert_not_called()

    def test_inconclusive_live_check_trusts_the_official_page(self):
        camera = {'youtube_page': 'https://resort.test/live', 'link': 'https://resort.test/live',
                  'video': 'https://resort.test/live', 'video_type': 'link'}
        response = Mock(text='<iframe src="https://www.youtube.com/embed/current0001"></iframe>')
        with patch.object(scraper.requests, 'get', return_value=response), \
             patch.object(scraper, 'youtube_live_status', return_value=None):
            self.assertTrue(scraper.update_youtube_link(camera))
        self.assertEqual((camera['video'], camera['video_type']), ('https://www.youtube.com/watch?v=current0001', 'youtube'))

    def test_removed_videos_are_reported_unavailable_but_bot_checks_are_not(self):
        client = Mock()
        client.__enter__ = Mock(return_value=client)
        client.__exit__ = Mock(return_value=False)
        with patch.object(scraper, 'YoutubeDL', return_value=client):
            client.extract_info.side_effect = Exception('ERROR: [youtube] x: This live stream recording is not available.')
            self.assertEqual(scraper.youtube_live_status('x'), 'unavailable')
            client.extract_info.side_effect = Exception("ERROR: [youtube] x: Sign in to confirm you're not a bot")
            self.assertIsNone(scraper.youtube_live_status('x'))
            client.extract_info.side_effect = None
            client.extract_info.return_value = {'live_status': 'is_live'}
            self.assertEqual(scraper.youtube_live_status('x'), 'is_live')


if __name__ == '__main__':
    unittest.main()
