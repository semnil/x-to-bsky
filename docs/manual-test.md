# Manual test in the browser

> 日本語版は [manual-test.ja.md](manual-test.ja.md) を参照してください.

The steps for testing the extension by hand in the browser.

1. Install from the Chrome Web Store, or `chrome://extensions` → Developer mode → load the folder. Before testing the loaded folder, disable the copy installed from the Chrome Web Store (see "How to test" in [AGENTS.md](../AGENTS.md))
2. Set the Bluesky handle and App Password on the options page → "Test Connection"
3. Make a test post on x.com → check the post on Bluesky
4. Post with an image → check that the image is shown on Bluesky
5. Thread post (several tweets with X's "+" button) → check that it becomes a reply chain on Bluesky too
6. Test with more than 300 characters → check that it is split automatically and posted as a thread
7. Turn it OFF in the popup → check that posting does not send anything to Bluesky. Then turn it back ON
8. Reply to an existing post → by default it is not posted to Bluesky. Check that it is posted once "Post replies to Bluesky" is turned ON in the settings
9. "Advanced" on the options page → check that changing and resetting the selectors takes effect
10. Enable link cards in the settings → check that the permission dialog is shown and the toggle turns ON after granting
11. Test post with a URL → check that a link card with a thumbnail is shown on Bluesky
12. Test post with the URL of a page that has neither `og:title` nor an HTML `<title>` → check that a link card without a title is generated (for a page with only `<title>`, that title is used)
13. Disable thumbnails in the settings → check that the card has only a title
14. Disable link cards in the settings → check that no card is generated
15. Turn on "Remove mentions that do not exist" and post `hello @no-such-handle.invalid` → check that Bluesky shows `hello`; a mention of an existing handle stays a link. Share a YouTube video to X with YouTube's share button and post it → check that Bluesky shows the title and the URL without `via` / `より` after them
16. In two Chromes signed in to the same account with sync on, change a post option in one → check that the other Chrome's options page shows it, and that the handle and the App Password are not carried over
17. Edit one of your posts on X where X offers editing (in the new X web client, `x.com/compose/post?edit_tweet_id=…`) and click "Update" → check that nothing is posted to Bluesky
18. Schedule a post on X and click "Schedule" → check that nothing is posted to Bluesky, neither then nor when X sends the post
