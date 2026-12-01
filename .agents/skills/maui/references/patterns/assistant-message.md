# Assistant message

Gallery: `/patterns/assistant-message`. Not on the `"maui"` barrel. Prefer this recipe; rebuild with barrel components. Package source: `"maui/src/patterns/AssistantMessage.tsx"` if you need a detail this file does not cover.

`AssistantMessage`: streaming **markdown reply**. Same reading scale as `Prose` (`proseHtml(size)`), column `proseContainerStyle`.

```tsx
<AssistantMessage size="sm" isAnimating={streaming}>
  {markdown}
</AssistantMessage>
```

Rebuild with `@pierre/words` + Maui tokens (`@pierre/words` and `@pierre/highlights` are Maui dependencies):

1. Root: `style(proseContainerStyle, { minWidth: 0 })`. `aria-live="polite"` and `aria-busy` while `isAnimating`.
2. `<Markdown>` from `@pierre/words/react` with `proseHtml(size)` on the root, resetting `@pierre/words/styles.css` block margins, list styles, blockquote border, and table borders so Maui prose owns spacing and type.
3. Fenced code: while `isIncomplete` is true, let `@pierre/words` highlight live with `createHighlightsPlugin` using Maui's `light-dark()` syntax theme inside a `CodeBlock`-matched shell (no `code-header`). Once closed, emit a slot via `plugins.renderers` (`frame: false`) and portal `<CodeBlock lang={lang}>{text}</CodeBlock>` with `preloadCodeHighlighter()` / `highlightCodeSync()` for zero-flash handoff.
4. Animation: pass `animated={{ animation: "fadeIn", duration: motionStreamDurationMs }}` and toggle `isAnimating`. While animating, apply `proseStreamingMarkers` so list markers fade with tokens.
5. `controls={false}`, `lineNumbers={false}`, `mode="streaming"`.

Do not wrap AssistantMessage in `Prose` — `proseHtml` already owns rhythm.

User turns in a chat are **not** this pattern: they are a right-aligned bubble (`prose("sm").paragraph`, `radius.md`, `shadow.subtle`, `background.element`, max-width ~80%). See [AI chat](../apps/ai-chat.md).
