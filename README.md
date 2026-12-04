# WPM Reader

Guided reading at the speed you choose: paste text, pick a words-per-minute pace and a chunk size, and a highlight walks through it.

https://tusharnegi.github.io/wpm/

- **Guide** mode highlights words in the full text; **Flash** mode shows one chunk at a time, centred, with a focus letter.
- Optional pauses at commas, full stops and paragraph ends.
- Open or drop a text, **EPUB** or **PDF** file. Books get a chapter picker, and guide mode shows one chapter at a time. PDF support loads Mozilla's pdf.js from a CDN the first time it's needed; scanned PDFs and copy-protected EPUBs can't be read.
- **Library**: every file or text you open is kept as a book, each with its own place. Press `L` to see them, pick one to continue, or delete it. Opening the same text twice reuses the copy you have.
- **Ease in**: each run starts at 70% speed and rises to full speed over about eight seconds, so you aren't thrown in at pace.
- **Rewind on resume**: pressing play after a pause steps back to the start of the sentence (or five words if it began long ago), so you pick up the thread. Jumping somewhere yourself resumes right there.
- **Stats** (`S`): words and minutes read today, your streak of days with a minute or more, your real pace over the last week, and a 14-day chart. Only time spent playing counts, not jumps.
- **Web pages**: press `U` or "Open link", paste a link anywhere on the page, or drop one in. The article's text (menus and ads removed) is fetched through [r.jina.ai](https://jina.ai/reader/), since a static page can't fetch other sites itself, so the link is sent to that service. Headings become chapters. Pasting a passage of 20 words or more anywhere adds it as a book too.
- **Two highlight styles**: *Highlight* slides a coloured block from chunk to chunk; *Bold* fades the whole text back and brings each chunk forward in full ink (`B` switches).
- Click any word or the progress bar to jump.
- Books, position, stats and settings are saved on the device (books in IndexedDB). Installable, works offline, and accepts text or links shared to it (`?text=…`, `?url=…`).

Keys: `Space` play/pause · `←` `→` speed (±10, Shift ±1) · `↑` `↓` chunk · `[` `]` sentence back/forward · `R` restart · `F` mode · `E` edit · `O` open file · `U` open link · `B` bold/highlight · `L` library · `S` stats · `T` font (serif, sans, JetBrains Mono) · `C` highlight colour · `,` `.` text size.

No build step: plain `index.html`, `style.css` and `app.js`. Run locally with `python3 -m http.server`.
