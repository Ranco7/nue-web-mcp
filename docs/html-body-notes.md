# Body notes in Direct HTML

Direct HTML keeps visible note and warning prose when the page marks it as a
labelled `<aside role="note">`, places it directly in an article or main
element, and the existing renderer selects that part of the page. It keeps the
note in document order. The note does not make a region more likely to win
selection. Ambiguous attributes, inline styles outside simple theme variables
on the note, or text that could introduce a new section boundary retain the
old rendering. Notes do not break an existing inline run. Ordinary sidebars and navigation are still excluded.
Direct HTML does not evaluate a site's CSS or JavaScript.

Offsets refer to the text Direct returns, including any notes it now retains.
If an earlier source cursor returns `SOURCE_CHANGED`, restart the source read.
An existing `read_output` cursor still reads its original saved response.
