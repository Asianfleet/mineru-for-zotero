# Resumable PDF parsing

Enable splitting in Data Storage to use qpdf on PDFs longer than 200 pages. The feature is off by default. It checks for qpdf under /opt/homebrew/bin, /usr/local/bin and /usr/bin, and uses /usr/bin/shasum to identify a local file. Leave the option off if these tools are unavailable.

Select one PDF attachment and choose **Check PDF split offline** to test extraction and checkpoint storage without contacting a server. Parsing uses the selected MinerU service and sends each part as a separate task, which may affect quota. The last part can be shorter. The merger remaps page numbers and prefixes image paths. Paragraphs and tables spanning a boundary remain separate.

Run the same parse command after interruption. If prompted about a previous final result, choose to reparse. Completed parts are reused, submitted tasks are polled and pending downloads are retried. **Recover MinerU download only** retries one pending online precise download without submitting a new task. Resume parsing afterwards to merge the parts.

The profile's mineru-copy/split-cache-v1 directory can contain sensitive document text, layouts, images and task IDs. Split PDFs are temporary. A successful result write removes its checkpoints. Startup removes stale jobs after seven days of inactivity. Changing the file, endpoint, parse mode, source or image setting can prevent reuse. A failed result write leaves checkpoints available for retry.
