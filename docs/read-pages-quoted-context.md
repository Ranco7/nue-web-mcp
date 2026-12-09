# Exact quote locations in read_pages

With a wholly quoted query, each matching passage keeps its case-sensitive `text` and absolute UTF-16 `start` and `end` in the normalized reader text. Optional `before` and `after` fields give the immediately preceding and following original text, up to 96 UTF-16 units on each side. They describe context, not additional verified matches. A link fragment, when resolved, bounds both the hit and its context.

For example, `start - before.length` is the context start, and `end + after.length` is its end. An absent side can indicate a source/section boundary or limited space. The reader prioritizes existing hits and diagnostics within both the character and UTF-8 budgets. Context may be shortened or omitted, including when the original response already needs clipping or a mixed batch has other evidence to preserve. Adding context never requires another source request.
