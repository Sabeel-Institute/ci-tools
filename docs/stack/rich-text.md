# Rich text: Lexical and react-native-enriched-html

## Your web bundle carries BOTH builds of Lexical

The web bundle grows far more than Lexical's published size, and the source
map lists `Lexical.dev.mjs` **and** `Lexical.prod.mjs` (and the same pair for
every `@lexical/*` package).

Lexical's default ESM entry statically imports both builds and picks one at run
time by `NODE_ENV`; Metro does not tree-shake, so both ship. Measured: about
990 KB of minified Lexical in the bundle, 445 KB once only the production build
is resolved. Every Lexical package also publishes the two builds under the
`development` and `production` export conditions, so ask for one — for Lexical
only, since other packages give those conditions their own meanings — and
include SUBPATHS: `@lexical/react` is imported as `@lexical/react/LexicalComposer`
and friends, and a pattern that stops at the package name leaves every one of
them on its development build:

```js
// metro.config.js
const lexicalBuild = process.env.NODE_ENV === 'production' ? 'production' : 'development';
config.resolver.resolveRequest = (context, moduleName, platform) =>
  context.resolveRequest(
    /^(lexical|@lexical\/[^/]+)(\/.*)?$/.test(moduleName)
      ? { ...context, unstable_conditionNames: [...context.unstable_conditionNames, lexicalBuild] }
      : context,
    moduleName,
    platform,
  );
```

Check the source map's `sources` after an export, every chunk of it: one
`*.prod.mjs` per module, and no `*.dev.mjs` anywhere.

## react-native-enriched-html: put the value in `<html>…</html>`

The editor opens with its last line cut off — the text is all there (a UI dump
shows it), the box is simply a line short — and the first keystroke or a later
layout pass sometimes fixes it, so it looks intermittent.

The library treats a value as its own HTML only inside `<html>…</html>`. A bare
`<p>…</p><ul>…</ul>` is still shown correctly, through its HTML normaliser, but
the FIRST height measurement (`MeasurementStore.getInitialText`) skips the
normaliser and measures the tags as plain text — one long paragraph, no list
indents, none of the extra height of lines in fallback fonts. The library
measures again once the view has parsed the value, but on first mount that
correction does not reach layout. Measured from cold starts on an emulator: one
line short every time (495 px for 542 px of text); enveloped, it fit every time.

```tsx
<EnrichedTextInput defaultValue={`<html>${html}</html>`} … />
```

Your HTML must then be in the library's own vocabulary (`p`, `br`, `b`, `i`,
`a`, `ul`, `ol`, `li` and its other tags), since it now goes to the strict
parser. Reproduce from a COLD start — force-stop and relaunch — before calling a
fix verified: a warm re-open can show the right height with the bug intact.

## Android: "Select all" on rendered rich text takes one paragraph
Long-press a description or comment drawn as one `<Text>` per paragraph and list
row: Select all highlights only the block you pressed, and a row without
`selectable` cannot be selected at all.

Each `<Text>` is its own Android `TextView`, and selection cannot cross views;
React Native has nothing like a selection container. The document must be ONE
view. A single `<Text>` with nested children works, but React Native cannot set a
leading-margin span from JavaScript, so wrapped list lines fall back to the left
edge. `react-native-enriched-html`'s `EnrichedText` with `selectable` is one
`TextView` with real list spans. Keep the browser on DOM elements: browser
selection already crosses them, and the library's web build renders through
`innerHTML` and pulls in TipTap. `uiautomator dump` does not list the floating
Copy / Select all toolbar (it is another window); find it in a screenshot.

## react-native-enriched-html: list numbers out of order, phantom list rows
An `<ol>` in `EnrichedText` (or the input) sometimes draws 1, 1, 2, 3, 3, 2, … with
empty numbered rows. Mostly on a cold start; warm re-opens look fine.

The Android `HtmlToSpannedConverter` keeps its list counter and empty-item flag in
STATIC fields, and a text view is parsed on the layout thread (`MeasurementStore`)
and the UI thread at once. Present in 1.1.1 and 1.2.0. Serialise the parse with
`patch-package`, one word, and add a test that reads the installed source so a
patch that silently stopped applying fails CI:

```java
// android/.../common/parser/EnrichedParser.java
public static synchronized <T> Spanned fromHtml(
    String source, T style, EnrichedSpanFactory<T> spanFactory, Pattern linkRegex) {
```

Measured on an emulator: five damaged lists in fourteen cold starts unpatched, none
in fourteen patched. Count cold starts (force-stop, relaunch, open); the list
markers are drawn, not text, so a UI dump cannot show the numbers.

## react-native-enriched-html on iOS: two lines run together, and an iPhone save keeps it
Text with a line break inside a paragraph shows as one line on an iPhone and two
on Android, and saving it from the iPhone editor stores the lines joined.

The iOS parser turns `<br>` into a newline only when another tag sits right beside
it (`><br>` or `<br><`); `line<br>line` loses the break. Never hand a phone a
`<br>` inside a paragraph: write each line as its own `<p>`, closing and reopening
any bold or link across the break. The phone editors have no in-paragraph break
anyway (Android's saves one as a new paragraph), so feed both editors the
`<p>`-per-line form and keep `<br>` for a browser editor. The same parser returns
a tapped link's `href` still entity-escaped (`&amp;`); Android decodes it, so
decode on iOS only.

## react-native-enriched-html: list bullets and numbers vanish in Arabic or Hebrew
Both list spans place the marker for a left-to-right paragraph; in a
right-to-left one it lands off the canvas. For a list whose item starts with an
RTL letter, emit `<p>• …</p>` / `<p>1. …</p>` lines instead, for the WHOLE list,
since splitting an `<ol>` restarts its numbering. The same parser collapses runs
of spaces as a browser would; send the second and later spaces as U+00A0 if the
stored text keeps them.
