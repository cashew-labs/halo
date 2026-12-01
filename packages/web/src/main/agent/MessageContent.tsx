import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Markdown,
  type AnimateOptions,
  type Components,
} from "@pierre/words/react";
import { createHighlightsPlugin } from "@pierre/words/highlights";
import type { Theme as HighlightsTheme } from "@pierre/highlights";
// @pierre/words ships required markdown animations and base styles as a CSS file.
import "@pierre/words/styles.css";
import {
  CodeBlock,
  backgroundColor,
  borderColor,
  colors,
  monoFontStyle,
  motionStreamDurationMs,
  proseContainerStyle,
  proseHtml,
  proseStreamingMarkers,
  shadowVars,
  type ProseSize,
} from "maui";
import { style, useStyles } from "purse-styles";

// Matches Maui's `mauiSyntaxColors` so streaming fences match `CodeBlock` on handoff.
const mauiSyntaxColors = {
  dark: {
    foreground: "#eeeeee",
    foregroundMuted: "#b4b4b4",
    comment: "#6e6e6e",
    keyword: "#8b8fd8",
    operator: "#d9a066",
    type: "#ecebe8",
    typeRef: "#e8c9a0",
    tag: "#baa7ff",
    attribute: "#b4b4b4",
    string: "#3dd68c",
    stringBright: "#7ee7b0",
    function: "#ecebe8",
    accent: "#a8a6f0",
  },
  light: {
    foreground: "#202020",
    foregroundMuted: "#646464",
    comment: "#646464",
    keyword: "#3e63dd",
    operator: "#a15c00",
    type: "#272962",
    typeRef: "#8a4b08",
    tag: "#008573",
    attribute: "#646464",
    string: "#0d74ce",
    stringBright: "#0588f0",
    function: "#202020",
    accent: "#3e63dd",
  },
} as const;

type MessageContentProps = {
  children: string;
  mode?: "static" | "streaming";
  /** When true, `@pierre/words` treats the markdown as actively streaming. */
  isAnimating?: boolean;
  size?: ProseSize;
  className?: string;
};

type CodeBlockSlot = {
  element: HTMLElement;
  lang: string;
  code: string;
  generation: number;
};

function createMauiHighlightsTheme(mode: "dark" | "light"): HighlightsTheme {
  const palette = mauiSyntaxColors[mode];
  return {
    id: `maui-${mode}`,
    name: `Maui ${mode}`,
    appearance: mode,
    style: {
      background: "transparent",
      text: palette.foreground,
      syntax: {
        comment: { color: palette.comment },
        "comment.doc": { color: palette.comment },
        string: { color: palette.string },
        "string.escape": { color: palette.stringBright },
        "string.regex": { color: palette.stringBright },
        "string.special": { color: palette.stringBright },
        "string.template": { color: palette.string },
        number: { color: palette.string },
        constant: { color: palette.keyword },
        boolean: { color: palette.keyword },
        keyword: { color: palette.keyword },
        "keyword.operator": { color: palette.operator },
        operator: { color: palette.operator },
        function: { color: palette.function },
        "function.method": { color: palette.function },
        "function.builtin": { color: palette.function },
        "function.call": { color: palette.function },
        type: { color: palette.type },
        "type.builtin": { color: palette.typeRef },
        constructor: { color: palette.typeRef },
        variable: { color: palette.foreground },
        "variable.builtin": { color: palette.keyword },
        "variable.member": { color: palette.foreground },
        "variable.parameter": { color: palette.foreground },
        property: { color: palette.foreground },
        tag: { color: palette.tag },
        "tag.jsx": { color: palette.tag },
        "tag.component": { color: palette.tag },
        attribute: { color: palette.attribute },
        punctuation: { color: palette.foregroundMuted },
        "punctuation.bracket": { color: palette.accent },
        "punctuation.delimiter": { color: palette.foregroundMuted },
        "punctuation.special": { color: palette.keyword },
      },
    },
  };
}

function escapeHtmlAttribute(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#13;")
    .replaceAll("\n", "&#10;");
}

const wordsComponents: Components = {
  // Maui proseHtml styles tables without adding a scroll container.
  table: (html) => `<div data-halo-table>${html}</div>`,
};

const wordsPlugins = {
  code: createHighlightsPlugin({
    themes: {
      dark: createMauiHighlightsTheme("dark"),
      light: createMauiHighlightsTheme("light"),
    },
    defaultColor: "light-dark()",
  }),
  renderers: [
    {
      language: [
        "ts",
        "typescript",
        "tsx",
        "js",
        "javascript",
        "css",
        "json",
        "bash",
        "sh",
        "shell",
        "text",
      ],
      frame: false,
      render({
        code,
        language,
        isIncomplete,
      }: {
        code: string;
        language: string;
        isIncomplete: boolean;
      }) {
        // Stream open fences live with `@pierre/words`; hand closed fences to Maui `CodeBlock`.
        // oxlint-disable-next-line unicorn/no-null -- `@pierre/words` renderer contract uses null to fall back to default code rendering.
        if (isIncomplete) return null;
        const trimmed = code.replace(/\n$/, "");
        return `<div data-maui-code-slot data-lang="${escapeHtmlAttribute(language)}" data-code="${escapeHtmlAttribute(trimmed)}"></div>`;
      },
    },
  ],
};

/** Markdown for user bubbles and streaming assistant replies, styled with Maui. */
export function MessageContent({
  children,
  mode = "static",
  isAnimating = false,
  size = "md",
  className,
}: MessageContentProps) {
  const rootClassName = useStyles(messageContentClass);
  const wordsClassName = useStyles(
    proseHtml(size),
    wordsRootClass,
    isAnimating ? proseStreamingMarkers : undefined,
  );
  const containerRef = useRef<HTMLDivElement | null>(null);
  const generationRef = useRef(0);
  const [codeSlots, setCodeSlots] = useState<CodeBlockSlot[]>([]);

  useLayoutEffect(() => {
    const root = containerRef.current;
    if (root === null) return;
    const elements = Array.from(
      root.querySelectorAll<HTMLElement>("[data-maui-code-slot]"),
    );
    setCodeSlots((previous) => {
      if (
        previous.length === elements.length &&
        previous.every(
          (slot, index) =>
            slot.element === elements[index] &&
            slot.element.childElementCount > 0 &&
            slot.lang === (elements[index]?.dataset.lang ?? "text") &&
            slot.code === (elements[index]?.dataset.code ?? ""),
        )
      ) {
        return previous;
      }
      const nextGeneration = ++generationRef.current;
      return elements.map((element) => ({
        element,
        lang: element.dataset.lang ?? "text",
        code: element.dataset.code ?? "",
        generation: nextGeneration,
      }));
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `@pierre/words` updates DOM slots imperatively when markdown props change.
  }, [children, isAnimating, mode]);

  return (
    <div
      ref={containerRef}
      className={joinClassNames(rootClassName, className)}
      aria-live={isAnimating ? "polite" : undefined}
      aria-busy={isAnimating || undefined}
    >
      <Markdown
        className={wordsClassName}
        mode={mode}
        isAnimating={isAnimating}
        animated={mode === "streaming" ? wordsAnimate : false}
        parseIncompleteMarkdown={mode === "streaming"}
        components={wordsComponents}
        plugins={wordsPlugins}
        controls={false}
        lineNumbers={false}
      >
        {children}
      </Markdown>
      {codeSlots.map((slot, index) =>
        createPortal(
          <CodeBlock lang={slot.lang}>{slot.code}</CodeBlock>,
          slot.element,
          `${index}-${slot.lang}-${slot.generation}`,
        ),
      )}
    </div>
  );
}

/** Snappy token fade-in matching Maui's streaming duration. */
const wordsAnimate: AnimateOptions = {
  animation: "fadeIn",
  duration: motionStreamDurationMs,
};

const messageContentClass = style(proseContainerStyle, {
  minWidth: 0,
  overflowWrap: "break-word",
});

// Reset `@pierre/words/styles.css` layout and typography defaults so Maui
// `proseHtml` and `CodeBlock` remain the single source of truth.
const wordsRootClass = style({
  display: "flex",
  flexDirection: "column",
  whiteSpace: "normal",
  // Override `@pierre/words`'s `overflow-wrap: anywhere` so table cells keep
  // their min-content widths and wide tables scroll instead of collapsing.
  overflowWrap: "break-word",
  "& > :empty": {
    display: "none",
  },
  "& [data-markdown='p'], & [data-markdown='ul'], & [data-markdown='ol'], & [data-markdown='blockquote'], & [data-markdown='table'], & [data-markdown='h1'], & [data-markdown='h2'], & [data-markdown='h3'], & [data-markdown='h4'], & [data-markdown='h5'], & [data-markdown='h6']":
    {
      marginBlock: 0,
    },
  "& [data-markdown='ul'], & [data-markdown='ol']": {
    listStyle: "none",
  },
  "& [data-markdown='li'] > :is(ul, ol, p)": {
    marginBlock: 0,
  },
  "& [data-markdown='blockquote']": {
    borderLeft: `2px solid ${colors.accent[10]}`,
    paddingLeft: "12px",
    opacity: 1,
  },
  "& [data-halo-table]": {
    minWidth: 0,
    overflowX: "auto",
  },
  "& [data-markdown='table']": {
    display: "table",
    fontSize: "inherit",
  },
  "& [data-markdown='th'], & [data-markdown='td']": {
    borderTop: "none",
    borderLeft: "none",
    borderRight: "none",
    borderBottom: `1px solid ${borderColor.border}`,
    padding: "6px 9px",
    minWidth: "10em",
  },
  "& tr:last-child [data-markdown='td']": {
    borderBottom: "none",
  },
  "& :not(pre) > [data-markdown='code']": {
    background: colors.gray[3],
    padding: "0.1em 0.35em",
    borderRadius: "4px",
    whiteSpace: "nowrap",
  },
  // Open streaming code fences mirror Maui's `CodeBlock` shell before handoff.
  "& [data-markdown='code-header']": {
    display: "none",
  },
  "& [data-markdown='code-block']": {
    ...monoFontStyle,
    fontSize: "12px",
    fontWeight: 400,
    boxShadow: shadowVars.subtle,
    border: "none",
    borderRadius: "6px",
    backgroundColor: backgroundColor.app,
    color: colors.gray[12],
    lineHeight: 1.6,
    marginBlock: 0,
    overflowX: "auto",
    padding: "12px",
  },
  "& [data-markdown='code-block'] pre": {
    display: "block",
    padding: 0,
    margin: 0,
    font: "inherit",
    lineHeight: "inherit",
    maxHeight: "none",
    overflow: "visible",
  },
  "& [data-markdown='code-block'] pre code": {
    whiteSpace: "pre",
  },
  "& [data-maui-code-slot]": {
    margin: 0,
    minWidth: 0,
  },
});

function joinClassNames(...classNames: Array<string | undefined>) {
  return classNames.filter(Boolean).join(" ");
}
