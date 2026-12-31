/**
 * Browser half of the using-kanban bundle.
 *
 *  - a right-Sidebar `Kanban` panel with search and project filters;
 *  - a composer chip with doing/todo/review counts that opens that panel;
 *  - a Tool view for `ukb` calls: board JSON becomes the same columns, other
 *    verbs a compact command card.
 *
 * Plain JS on purpose: the browser module table supplies React, so a DSH bundle
 * needs no build step to ship a client plugin.
 */
window.__ModuleLoader__.load({
  id: "@wayblink/kanbanplus-dsh",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;
    /** Latest client context, for the chip's click handler. */
    const ctxRef = { current: null };

    /* --------------------------------- tokens -------------------------------- */

    /** Host theme tokens, each with a neutral fallback so a rename degrades. */
    const T = {
      text: "var(--dsw-alias-label-primary, currentColor)",
      text2:
        "var(--dsw-alias-label-secondary, color-mix(in srgb, currentColor 70%, transparent))",
      text3:
        "var(--kp-muted-text, var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 52%, transparent)))",
      caption:
        "var(--kp-muted-text, var(--dsw-alias-label-caption, color-mix(in srgb, currentColor 45%, transparent)))",
      base: "var(--dsw-alias-bg-base, transparent)",
      layer1:
        "var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 4%, transparent))",
      layer2:
        "var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 7%, transparent))",
      card: "var(--dsw-alias-card-fill, color-mix(in srgb, currentColor 3%, transparent))",
      border1:
        "var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 10%, transparent))",
      border2:
        "var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent))",
      border3:
        "var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 26%, transparent))",
      hover:
        "var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 7%, transparent))",
      accent:
        "var(--kp-accent-text, var(--dsw-alias-brand-primary, currentColor))",
      business:
        "var(--kp-accent-text, var(--dsw-alias-state-business-primary, color-mix(in srgb, currentColor 72%, transparent)))",
      success:
        "var(--kp-success-text, var(--dsw-alias-state-success-primary, color-mix(in srgb, currentColor 62%, transparent)))",
      warn: "var(--kp-warn-text, var(--dsw-alias-state-warn-primary, color-mix(in srgb, currentColor 55%, transparent)))",
      danger:
        "var(--kp-danger-text, var(--dsw-alias-state-error-primary, color-mix(in srgb, currentColor 80%, transparent)))",
    };

    // Host semantic colors are designed for fills and icons, not 10–12px text.
    // Mixing them toward the Host label color keeps small panel text readable
    // in both built-in themes without changing the Tool view or composer chip.
    const PANEL_TEXT_MIX = 55;
    function panelTextColor(token) {
      return `color-mix(in srgb, ${token} ${PANEL_TEXT_MIX}%, var(--dsw-alias-label-primary, currentColor))`;
    }

    // The sidebar is a purpose-built command surface. Keeping one fixed midnight
    // palette here makes the console, cockpit and board read as one instrument
    // even when the Host itself is in its light theme.
    const DARK = {
      text: "#e6edf8",
      text2: "#a7b6ce",
      text3: "#7688a5",
      caption: "#7688a5",
      base: "#080d18",
      layer1: "rgba(148, 163, 184, 0.08)",
      layer2: "rgba(148, 163, 184, 0.14)",
      card: "rgba(15, 23, 42, 0.72)",
      border1: "rgba(148, 163, 184, 0.16)",
      border2: "rgba(148, 163, 184, 0.26)",
      border3: "rgba(148, 163, 184, 0.38)",
      hover: "rgba(148, 163, 184, 0.12)",
      accent: "#7dd3fc",
      business: "#7dd3fc",
      success: "#34d399",
      warn: "#fbbf24",
      danger: "#fb7185",
    };

    // An explicit light palette is required rather than only removing `dark`:
    // the Host may itself be dark, while the user asks this panel to stay light.
    const LIGHT = {
      text: "#172033",
      text2: "#526077",
      text3: "#4b5563",
      caption: "#5f6b7a",
      base: "#f3f6fb",
      layer1: "rgba(71, 85, 105, 0.06)",
      layer2: "rgba(71, 85, 105, 0.10)",
      card: "rgba(255, 255, 255, 0.82)",
      border1: "rgba(71, 85, 105, 0.14)",
      border2: "rgba(71, 85, 105, 0.22)",
      border3: "rgba(71, 85, 105, 0.32)",
      hover: "rgba(71, 85, 105, 0.08)",
      accent: "#0369a1",
      business: "#0369a1",
      success: "#047857",
      warn: "#b45309",
      danger: "#be123c",
    };

    const TAB_KIND = "ukb-board";
    const TAB_ID = "@wayblink/kanbanplus-dsh/board";
    const COCKPIT_COLLAPSED_KEY = "ukb.panel.cockpit.collapsed";
    const PULSE_RANGE_KEY = "ukb.panel.cockpit.range";
    const THEME_MODE_KEY = "ukb.panel.theme";
    const THEME_MODES = ["system", "light", "dark"];
    const THEME_LABEL = {
      system: "Follow DSH",
      light: "Light",
      dark: "Dark",
    };

    // Flow order: work first, history third-from-last, the shelf last — the same
    // order the `ukb web` board uses.
    const STATES = ["todo", "doing", "review", "done", "someday"];
    const STATE_LABEL = {
      someday: "Someday",
      todo: "Todo",
      doing: "Doing",
      review: "Review",
      done: "Done",
    };
    /**
     * Rows a column shows per page.
     *
     * The column header carries the full count and the footer moves through
     * pages or expands the column, so a long history is never silently cut off.
     */
    const ROWS_PER_PAGE = 25;
    // One hue per state, the same values the `ukb web` board uses (`--col-*`),
    // so a card area is recognizable before its label is read.
    const STATE_COLOR = {
      todo: "#64748b",
      doing: "#2563eb",
      review: "#d97706",
      done: "#16a34a",
      someday: "#8b8fa3",
    };

    /* -------------------------------- primitives ------------------------------ */

    function chip(text, options = {}) {
      const {
        strong = false,
        color = null,
        mono = false,
        dark = false,
      } = options;
      const P = dark ? DARK : T;
      return h(
        "span",
        {
          style: {
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            padding: "1px 7px",
            height: 18,
            borderRadius: 999,
            font: mono
              ? "500 10.5px/1 ui-monospace, SFMono-Regular, Menlo, monospace"
              : "500 11px/1 inherit",
            letterSpacing: "0.01em",
            color: color ?? (strong ? P.text : P.text2),
            background: P.layer1,
            border: `1px solid ${P.border1}`,
            whiteSpace: "nowrap",
            maxWidth: 180,
            overflow: "hidden",
            textOverflow: "ellipsis",
          },
          title: typeof text === "string" ? text : "",
        },
        text,
      );
    }

    function iconButton(label, onClick, active = false, options = {}) {
      const P = options.dark === true ? DARK : T;
      return h(
        "button",
        {
          type: "button",
          onClick,
          className: options.className,
          title: label,
          "aria-label": label,
          "data-action": options.action,
          style: {
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            height: 30,
            minWidth: 30,
            padding: "0 10px",
            borderRadius: 9,
            border: `1px solid ${active ? P.border3 : P.border1}`,
            background: active ? P.layer2 : "transparent",
            color: active ? P.text : P.text2,
            font: "500 11px/1 inherit",
            cursor: "pointer",
            transition:
              "background 120ms ease, border-color 120ms ease, color 120ms ease",
          },
        },
        label,
      );
    }

    function readThemeMode() {
      try {
        const saved = globalThis.localStorage?.getItem(THEME_MODE_KEY);
        return THEME_MODES.includes(saved) ? saved : "system";
      } catch {
        return "system";
      }
    }

    function writeThemeMode(mode) {
      try {
        if (mode === "system") {
          globalThis.localStorage?.removeItem?.(THEME_MODE_KEY);
        } else {
          globalThis.localStorage?.setItem(THEME_MODE_KEY, mode);
        }
      } catch {
        // A blocked storage API must not make the theme control unusable.
      }
    }

    /**
     * Resolve the optional theme service without reading a Cordis property
     * that was not injected: `ctx.theme` throws until a plugin declares it in
     * `inject`, while `ctx.get("theme")` is the supported optional lookup.
     */
    function hostColorScheme(ctx) {
      let theme;
      if (typeof ctx?.get === "function") {
        try {
          theme = ctx.get("theme");
        } catch {
          theme = undefined;
        }
      }
      if (theme === undefined) {
        try {
          theme = ctx?.theme;
        } catch {
          theme = undefined;
        }
      }
      try {
        const snapshot =
          typeof theme?.getTheme === "function" ? theme.getTheme() : theme;
        const scheme =
          snapshot === "dark" || snapshot === "light"
            ? snapshot
            : (snapshot?.active?.colorScheme ?? snapshot?.colorScheme);
        return scheme === "dark" ? "dark" : "light";
      } catch {
        return "light";
      }
    }

    /** Panel-local theme choice; `system` follows the Host's theme/change event. */
    function usePanelTheme() {
      const [mode, setMode] = useState(readThemeMode);
      const [hostScheme, setHostScheme] = useState(() =>
        hostColorScheme(ctxRef.current),
      );
      useEffect(() => {
        const ctx = ctxRef.current;
        if (typeof ctx?.on !== "function") return undefined;
        return ctx.on("theme/change", (snapshot) => {
          setHostScheme(
            snapshot?.active?.colorScheme === "dark" ? "dark" : "light",
          );
        });
      }, []);
      const dark =
        mode === "dark" || (mode === "system" && hostScheme === "dark");
      const cycleMode = useCallback(() => {
        setMode((current) => {
          const next =
            THEME_MODES[
              (THEME_MODES.indexOf(current) + 1) % THEME_MODES.length
            ];
          writeThemeMode(next);
          return next;
        });
      }, []);
      return { mode, dark, cycleMode };
    }

    /**
     * Explicit modes override Host aliases only inside this panel. Follow mode
     * inherits them unchanged, including third-party DSH themes.
     */
    function panelThemeStyle(mode, dark) {
      if (mode === "system") return { colorScheme: dark ? "dark" : "light" };
      const palette = dark ? DARK : LIGHT;
      return {
        colorScheme: dark ? "dark" : "light",
        "--dsw-alias-label-primary": palette.text,
        "--dsw-alias-label-secondary": palette.text2,
        "--dsw-alias-label-tertiary": palette.text3,
        "--dsw-alias-label-caption": palette.caption,
        "--dsw-alias-bg-base": palette.base,
        "--dsw-alias-bg-overlay": dark ? "#0f172a" : "#ffffff",
        "--dsw-alias-bg-layer-1": palette.layer1,
        "--dsw-alias-bg-layer-2": palette.layer2,
        "--dsw-alias-card-fill": palette.card,
        "--dsw-alias-border-l1": palette.border1,
        "--dsw-alias-border-l2": palette.border2,
        "--dsw-alias-border-l3": palette.border3,
        "--dsw-alias-interactive-bg-hover": palette.hover,
        "--dsw-alias-brand-primary": palette.accent,
        "--dsw-alias-state-business-primary": palette.business,
        "--dsw-alias-state-success-primary": palette.success,
        "--dsw-alias-state-warn-primary": palette.warn,
        "--dsw-alias-state-error-primary": palette.danger,
      };
    }

    /**
     * Tooltip and state-pill colours are explicit per scheme. The Host's
     * `--dsw-alias-bg-overlay` is mid-gray in its dark theme (#61666b), so
     * small semantic labels mixed onto it drop below WCAG AA 4.5:1. The
     * foreground/background pairs below are verified in render.test.js.
     */
    const COCKPIT_THEME = {
      light: {
        surface: "#ffffff",
        text: "#172033",
        muted: "#4b5563",
        projectBg: "#e0f2fe",
        projectText: "#075985",
        stateBg: "#eef2f7",
        stateText: "#172033",
        doneBg: "#dcfce7",
        doneText: "#065f46",
        reviewBg: "#ede9fe",
        reviewText: "#5b21b6",
        doingBg: "#e0f2fe",
        doingText: "#075985",
        runtimeBg: "#dcfce7",
        runtimeText: "#065f46",
        staleBg: "#fef3c7",
        staleText: "#78350f",
        updatedBg: "#ffffff",
        updatedText: "#4b5563",
        mutedBg: "#eef2f7",
        mutedText: "#4b5563",
      },
      dark: {
        surface: "#0f172a",
        text: "#e6edf8",
        muted: "#b7c4d8",
        projectBg: "#12354a",
        projectText: "#a5e3ff",
        stateBg: "#263244",
        stateText: "#f1f5f9",
        doneBg: "#123a30",
        doneText: "#8ff0c8",
        reviewBg: "#2e2356",
        reviewText: "#d8ccff",
        doingBg: "#12354a",
        doingText: "#a5e3ff",
        runtimeBg: "#123a30",
        runtimeText: "#8ff0c8",
        staleBg: "#3a2a08",
        staleText: "#fde68a",
        updatedBg: "#0f172a",
        updatedText: "#b7c4d8",
        mutedBg: "#263244",
        mutedText: "#b7c4d8",
      },
    };

    function cockpitThemeStyle(dark) {
      const palette = COCKPIT_THEME[dark ? "dark" : "light"];
      return {
        "--kp-tip-surface": palette.surface,
        "--kp-tip-text": palette.text,
        "--kp-tip-muted": palette.muted,
        "--kp-tip-proj-bg": palette.projectBg,
        "--kp-tip-proj-text": palette.projectText,
        "--kp-tip-state-bg": palette.stateBg,
        "--kp-tip-state-text": palette.stateText,
        "--kp-tip-done-bg": palette.doneBg,
        "--kp-tip-done-text": palette.doneText,
        "--kp-tip-review-bg": palette.reviewBg,
        "--kp-tip-review-text": palette.reviewText,
        "--kp-tip-doing-bg": palette.doingBg,
        "--kp-tip-doing-text": palette.doingText,
        // #3906 status text: paired solid backgrounds keep every small badge,
        // timestamp and stale note at WCAG AA in both explicit modes.
        "--kp-status-runtime-bg": palette.runtimeBg,
        "--kp-status-runtime-text": palette.runtimeText,
        "--kp-status-board-bg": palette.stateBg,
        "--kp-status-board-text": palette.stateText,
        "--kp-status-stale-bg": palette.staleBg,
        "--kp-status-stale-text": palette.staleText,
        "--kp-status-pending-bg": palette.doingBg,
        "--kp-status-pending-text": palette.doingText,
        "--kp-status-empty-bg": palette.stateBg,
        "--kp-status-empty-text": palette.stateText,
        "--kp-status-source-bg": palette.projectBg,
        "--kp-status-source-text": palette.projectText,
        "--kp-status-updated-bg": palette.updatedBg,
        "--kp-status-updated-text": palette.updatedText,
        "--kp-status-note-bg": palette.staleBg,
        "--kp-status-note-text": palette.staleText,
        "--kp-status-muted-bg": palette.mutedBg,
        "--kp-status-muted-text": palette.mutedText,
      };
    }

    function projectSelect(
      projects,
      value,
      onChange,
      following = false,
      dark = false,
    ) {
      const P = dark ? DARK : T;
      return h(
        "select",
        {
          value: value ?? "",
          "aria-label": "Project",
          onChange: (event) =>
            onChange(event.target.value === "" ? null : event.target.value),
          title: following
            ? `Filter by project — following this session's workspace (${value})`
            : "Filter by project",
          style: {
            height: 30,
            padding: "0 9px",
            borderRadius: 9,
            border: `1px solid ${P.border1}`,
            background: P.layer1,
            color: P.text,
            colorScheme: dark ? "dark" : undefined,
            font: "500 11.5px/1 inherit",
            cursor: "pointer",
            maxWidth: 170,
            minWidth: 0,
          },
        },
        h("option", { value: "" }, "All projects"),
        ...projects.map((project) =>
          h("option", { key: project, value: project }, project),
        ),
      );
    }

    function projectShortcut({
      label,
      action,
      active,
      disabled,
      title,
      onClick,
      dark = false,
      className,
    }) {
      return h(
        "button",
        {
          type: "button",
          className,
          "data-action": action,
          "aria-pressed": active,
          "aria-label": `${label} — ${title}`,
          disabled,
          title,
          onClick,
          style: {
            height: 30,
            padding: "0 8px",
            borderRadius: 9,
            border: `1px solid ${
              active
                ? dark
                  ? DARK.accent
                  : T.accent
                : dark
                  ? DARK.border1
                  : T.border1
            }`,
            background: active
              ? dark
                ? DARK.layer2
                : T.layer2
              : "transparent",
            color: active
              ? dark
                ? DARK.text
                : T.text
              : dark
                ? DARK.text2
                : T.text2,
            font: "650 10.5px/1 inherit",
            letterSpacing: "0.02em",
            flexShrink: 0,
            cursor: disabled ? "default" : "pointer",
            opacity: disabled ? 0.45 : 1,
            colorScheme: dark ? "dark" : undefined,
          },
        },
        label,
      );
    }

    function searchInput(value, onChange, dark = false) {
      const P = dark ? DARK : T;
      return h(
        "div",
        {
          className: "kp-search",
          style: {
            display: "flex",
            alignItems: "center",
            flex: "1 1 160px",
            minWidth: 140,
          },
        },
        h(
          "label",
          {
            style: {
              display: "flex",
              alignItems: "center",
              gap: 6,
              width: "100%",
              height: 32,
              padding: "0 10px",
              borderRadius: 9,
              border: `1px solid ${P.border1}`,
              background: P.layer1,
              color: P.text,
              colorScheme: dark ? "dark" : undefined,
            },
          },
          h(
            "svg",
            {
              width: 13,
              height: 13,
              viewBox: "0 0 24 24",
              "aria-hidden": true,
              style: { flex: "0 0 auto", opacity: 0.6 },
            },
            h("circle", {
              cx: 11,
              cy: 11,
              r: 7,
              fill: "none",
              stroke: "currentColor",
              strokeWidth: 2,
            }),
            h("path", {
              d: "M16.5 16.5 21 21",
              fill: "none",
              stroke: "currentColor",
              strokeWidth: 2,
              strokeLinecap: "round",
            }),
          ),
          h("input", {
            value,
            onChange: (event) => onChange(event.target.value),
            placeholder: "Filter cards…",
            "aria-label": "Filter cards",
            style: {
              flex: "1 1 auto",
              minWidth: 0,
              border: "none",
              outline: "none",
              background: "transparent",
              color: P.text,
              font: "400 12px/1 inherit",
            },
          }),
          value === ""
            ? null
            : h(
                "button",
                {
                  type: "button",
                  onClick: () => onChange(""),
                  title: "Clear filter",
                  style: {
                    border: "none",
                    background: "transparent",
                    color: P.text3,
                    cursor: "pointer",
                    font: "500 13px/1 inherit",
                    padding: 0,
                  },
                },
                "×",
              ),
        ),
      );
    }

    /* ---------------------------------- cards --------------------------------- */

    /** One font for every meta mark: scope, id, priority, counts and owner. */
    const META_FONT =
      "500 10px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace";

    /** A compact priority label: HIGH is loud, NORMAL/LOW stay quiet. */
    function priorityBadge(card, dark = false) {
      const priority = card.priority ?? "normal";
      const high = priority === "high";
      const P = dark ? DARK : T;
      return h(
        "span",
        {
          "data-priority": priority,
          title: `${priority} priority`,
          style: {
            flex: "0 0 auto",
            padding: high ? "0 4px" : "0 2px",
            borderRadius: 4,
            border: high
              ? `1px solid color-mix(in srgb, ${P.danger} 32%, transparent)`
              : "none",
            background: high
              ? `color-mix(in srgb, ${P.danger} 11%, transparent)`
              : "none",
            color: high ? P.danger : P.text3,
            font: META_FONT,
            letterSpacing: "0.02em",
            opacity: priority === "low" ? 0.65 : 1,
          },
        },
        priority === "high" ? "HIGH" : priority === "low" ? "LOW" : "NORMAL",
      );
    }

    /* ------------------------------- markdown ------------------------------- */

    /**
     * Flanking rules for a `*` or `_` delimiter run. The caller passes Unicode
     * code points, not UTF-16 halves, so an emoji next to `_em_` counts as a
     * symbol rather than as half a surrogate.
     */
    function delimiterFlanking(before, after) {
      const beforeSpace = before === "" || /\s/u.test(before);
      const afterSpace = after === "" || /\s/u.test(after);
      const beforePunct = before !== "" && /[\p{P}\p{S}]/u.test(before);
      const afterPunct = after !== "" && /[\p{P}\p{S}]/u.test(after);
      const leftFlanking =
        !afterSpace && (!afterPunct || beforeSpace || beforePunct);
      const rightFlanking =
        !beforeSpace && (!beforePunct || afterSpace || afterPunct);
      return { leftFlanking, rightFlanking, beforePunct, afterPunct };
    }

    /**
     * CommonMark's delimiter-stack pairing for `*` and `_`.
     *
     * Runs are split into one entry per delimiter character and paired in
     * stack order, so tags can only nest and never cross. `openersBottom` and
     * `jumps` remember failed searches, which keeps unclosed runs
     * (`"_a ".repeat(n)`) linear instead of quadratic. `_` has already been
     * given CommonMark's intraword restriction by the tokenizer.
     */
    function balanceInlineDelimiters(delimiters) {
      const max = delimiters.length;
      if (max === 0) return;
      const openersBottom = {
        "*": [-1, -1, -1, -1, -1, -1],
        _: [-1, -1, -1, -1, -1, -1],
      };
      const jumps = [];
      let headerIdx = 0;
      let lastTokenIdx = -2;

      for (let closerIdx = 0; closerIdx < max; closerIdx += 1) {
        const closer = delimiters[closerIdx];
        jumps.push(0);

        if (
          delimiters[headerIdx].marker !== closer.marker ||
          lastTokenIdx !== closer.token - 1
        ) {
          headerIdx = closerIdx;
        }
        lastTokenIdx = closer.token;
        if (!closer.close) continue;

        const bottoms = openersBottom[closer.marker];
        const bottomKey = (closer.open ? 3 : 0) + (closer.length % 3);
        const minOpenerIdx = bottoms[bottomKey];
        let openerIdx = headerIdx - jumps[headerIdx] - 1;
        let newMinOpenerIdx = openerIdx;

        for (; openerIdx > minOpenerIdx; openerIdx -= jumps[openerIdx] + 1) {
          const opener = delimiters[openerIdx];
          if (opener.marker !== closer.marker) continue;
          if (!opener.open || opener.end >= 0) continue;

          let isOddMatch = false;
          if (opener.close || closer.open) {
            if ((opener.length + closer.length) % 3 === 0) {
              if (opener.length % 3 !== 0 || closer.length % 3 !== 0) {
                isOddMatch = true;
              }
            }
          }
          if (isOddMatch) continue;

          // A run that cannot open lets future searches skip it wholesale.
          const lastJump =
            openerIdx > 0 && !delimiters[openerIdx - 1].open
              ? jumps[openerIdx - 1] + 1
              : 0;
          jumps[closerIdx] = closerIdx - openerIdx + lastJump;
          jumps[openerIdx] = lastJump;
          closer.open = false;
          opener.end = closerIdx;
          opener.close = false;
          newMinOpenerIdx = -1;
          lastTokenIdx = -2;
          break;
        }

        if (newMinOpenerIdx !== -1) {
          bottoms[bottomKey] = newMinOpenerIdx;
        }
      }
    }

    /** Turn matched delimiters into `em`/`strong` open and close markers. */
    function applyInlineEmphasis(tokens, delimiters) {
      for (let i = delimiters.length - 1; i >= 0; i -= 1) {
        const startDelimiter = delimiters[i];
        if (
          (startDelimiter.marker !== "*" && startDelimiter.marker !== "_") ||
          startDelimiter.end === -1
        ) {
          continue;
        }
        const endDelimiter = delimiters[startDelimiter.end];
        if (!endDelimiter) continue;
        const isStrong =
          i > 0 &&
          delimiters[i - 1].end === startDelimiter.end + 1 &&
          delimiters[i - 1].marker === startDelimiter.marker &&
          delimiters[i - 1].token === startDelimiter.token - 1 &&
          delimiters[startDelimiter.end + 1]?.token === endDelimiter.token + 1;
        const openToken = tokens[startDelimiter.token];
        const closeToken = tokens[endDelimiter.token];
        if (!openToken || !closeToken) continue;
        openToken.type = isStrong ? "strong_open" : "em_open";
        openToken.value = "";
        closeToken.type = isStrong ? "strong_close" : "em_close";
        closeToken.value = "";
        if (isStrong) {
          const first = tokens[delimiters[i - 1].token];
          const last = tokens[delimiters[startDelimiter.end + 1].token];
          if (first) {
            first.type = "text";
            first.value = "";
          }
          if (last) {
            last.type = "text";
            last.value = "";
          }
          i -= 1;
        }
      }
    }

    /** ASCII C0 controls and DEL, which WHATWG URL parsing would strip. */
    function hasAsciiControl(value) {
      const text = String(value ?? "");
      for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code <= 0x1f || code === 0x7f) return true;
      }
      return false;
    }

    /** Existing link policy: absolute web/mailto links and in-page anchors. */
    function isSafeInlineHref(href) {
      if (hasAsciiControl(href)) return false;
      return /^(https?:\/\/|mailto:|#)/iu.test(href);
    }

    /**
     * Inline Markdown as a small AST.
     *
     * Code spans, explicit links and bare URLs are recognized before emphasis
     * and become atomic tokens, so delimiters inside them are never rewritten.
     * Only the text between those tokens (and link labels) is balanced with
     * the linear delimiter stack; React escapes text when it renders.
     */
    function inlineMarkdownNodes(text, options = {}) {
      const source = String(text ?? "");
      const allowLinks = options.allowLinks !== false;
      const allowUrls = options.allowUrls !== false;
      const tokens = [];
      const delimiters = [];

      const appendText = (value) => {
        if (value === "") return;
        const last = tokens[tokens.length - 1];
        if (last && last.type === "text") last.value += value;
        else tokens.push({ type: "text", value });
      };
      const charBefore = (index) => {
        if (index <= 0) return "";
        const code = source.codePointAt(index - 1) ?? 0;
        if (code >= 0xdc00 && code <= 0xdfff && index >= 2) {
          return String.fromCodePoint(source.codePointAt(index - 2) ?? 0);
        }
        return String.fromCodePoint(code);
      };
      const charAfter = (index) => {
        if (index >= source.length) return "";
        return String.fromCodePoint(source.codePointAt(index) ?? 0);
      };
      // The scanner visits openers in source order, so the next `]` and `](`
      // positions only move forward. Cache them instead of scanning the same
      // suffix again for every `[`.
      let nextCloseAt = -2;
      let nextLinkCloseAt = -2;
      const findNextClose = (from) => {
        if (nextCloseAt === -1 || nextCloseAt >= from) return nextCloseAt;
        nextCloseAt = source.indexOf("]", from);
        return nextCloseAt;
      };
      const findNextLinkClose = (from) => {
        if (nextLinkCloseAt === -1 || nextLinkCloseAt >= from) {
          return nextLinkCloseAt;
        }
        nextLinkCloseAt = source.indexOf("](", from);
        return nextLinkCloseAt;
      };
      // Once a scan from an opener proves there is no `]` or `](` left, every
      // later `[` fails for the same reason; remember that boundary instead
      // of re-scanning the remaining suffix for each opener.
      let noLinkFrom = Infinity;
      const readBracketLink = (open) => {
        if (open >= noLinkFrom) return null;
        const close = findNextClose(open + 1);
        if (close === -1) {
          noLinkFrom = Math.min(noLinkFrom, open + 1);
          return null;
        }
        if (source[close + 1] !== "(") {
          if (findNextLinkClose(open + 1) === -1) {
            noLinkFrom = Math.min(noLinkFrom, open + 1);
          }
          return null;
        }
        const closeParen = source.indexOf(")", close + 2);
        if (closeParen === -1) {
          noLinkFrom = Math.min(noLinkFrom, open + 1);
          return null;
        }
        const destination = source.slice(close + 2, closeParen).trim();
        if (destination === "") {
          if (findNextLinkClose(close + 2) === -1) {
            noLinkFrom = Math.min(noLinkFrom, open + 1);
          }
          return null;
        }
        const parts = /^(\S+)(?:\s+"[^"]*")?$/u.exec(destination);
        if (!parts) {
          if (findNextLinkClose(close + 2) === -1) {
            noLinkFrom = Math.min(noLinkFrom, open + 1);
          }
          return null;
        }
        return {
          label: source.slice(open + 1, close),
          href: parts[1],
          end: closeParen + 1,
        };
      };

      let index = 0;
      while (index < source.length) {
        const char = source[index];

        if (char === "`") {
          const end = source.indexOf("`", index + 1);
          if (end > index + 1) {
            tokens.push({ type: "code", value: source.slice(index + 1, end) });
            index = end + 1;
            continue;
          }
        }

        if (char === "[" && allowLinks) {
          const link = readBracketLink(index);
          if (link) {
            const children = inlineMarkdownNodes(link.label, {
              ...options,
              allowLinks: false,
              allowUrls: false,
            });
            if (isSafeInlineHref(link.href)) {
              tokens.push({ type: "link", href: link.href, children });
            } else {
              for (const child of children) tokens.push(child);
            }
            index = link.end;
            continue;
          }
        }

        if (
          char === "h" &&
          allowUrls &&
          (source.startsWith("http://", index) ||
            source.startsWith("https://", index)) &&
          (index === 0 || /[\s(]/u.test(source[index - 1]))
        ) {
          let end = index;
          while (end < source.length && !/[\s<>()]/u.test(source[end]))
            end += 1;
          // Mixed trailing delimiter runs can close nested emphasis outside the
          // URL (`**_see https://…_**`). Split the whole `*`/`_` suffix into
          // same-character runs so the delimiter stack can pair each run; any
          // run that remains unmatched is restored below.
          let urlEnd = end;
          while (
            urlEnd > index &&
            (source[urlEnd - 1] === "*" || source[urlEnd - 1] === "_")
          ) {
            urlEnd -= 1;
          }
          const url = source.slice(index, urlEnd);
          if (isSafeInlineHref(url)) {
            const urlIndex = tokens.length;
            tokens.push({ type: "url", href: url, value: url });
            let tail = urlEnd;
            while (tail < end) {
              const marker = source[tail];
              let run = 1;
              while (tail + run < end && source[tail + run] === marker) {
                run += 1;
              }
              const before = charBefore(tail);
              const after = charAfter(tail + run);
              const { leftFlanking, rightFlanking, afterPunct } =
                delimiterFlanking(before, after);
              // A marker split off a bare URL may only close emphasis that
              // wraps the URL; it must not open a new emphasis range after it.
              const canClose =
                marker === "_"
                  ? rightFlanking && (!leftFlanking || afterPunct)
                  : rightFlanking;
              for (let offset = 0; offset < run; offset += 1) {
                tokens.push({
                  type: "delim",
                  value: marker,
                  fromUrlTail: true,
                  fromUrlIndex: urlIndex,
                });
                delimiters.push({
                  marker,
                  length: run,
                  token: tokens.length - 1,
                  open: false,
                  close: canClose,
                  end: -1,
                });
              }
              tail += run;
            }
            index = end;
          } else {
            appendText(source.slice(index, end));
            index = end;
          }
          continue;
        }

        if (char === "*" || char === "_") {
          let run = 1;
          while (source[index + run] === char) run += 1;
          const before = charBefore(index);
          const after = charAfter(index + run);
          const { leftFlanking, rightFlanking, beforePunct, afterPunct } =
            delimiterFlanking(before, after);
          const canOpen =
            char === "_"
              ? leftFlanking && (!rightFlanking || beforePunct)
              : leftFlanking;
          const canClose =
            char === "_"
              ? rightFlanking && (!leftFlanking || afterPunct)
              : rightFlanking;
          for (let offset = 0; offset < run; offset += 1) {
            tokens.push({ type: "delim", value: char });
            delimiters.push({
              marker: char,
              length: run,
              token: tokens.length - 1,
              open: canOpen,
              close: canClose,
              end: -1,
            });
          }
          index += run;
          continue;
        }

        appendText(char);
        index += 1;
      }

      balanceInlineDelimiters(delimiters);
      applyInlineEmphasis(tokens, delimiters);

      // Fold back only the still-unmatched delimiters starting right after the
      // URL. Once a closer has been used for emphasis, anything after it stays
      // ordinary text: it must not jump across the closing tag into the href.
      for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
        const token = tokens[tokenIndex];
        if (token.type !== "url") continue;
        let runEnd = tokenIndex + 1;
        let suffix = "";
        while (
          runEnd < tokens.length &&
          tokens[runEnd].fromUrlTail &&
          tokens[runEnd].fromUrlIndex === tokenIndex &&
          tokens[runEnd].type === "delim"
        ) {
          suffix += tokens[runEnd].value;
          runEnd += 1;
        }
        if (suffix === "") continue;
        const fullUrl = token.value + suffix;
        if (!isSafeInlineHref(fullUrl)) continue;
        token.value = fullUrl;
        token.href = fullUrl;
        for (let consume = tokenIndex + 1; consume < runEnd; consume += 1) {
          tokens[consume].consumed = true;
        }
      }
      // Compact once instead of splicing in a loop (the latter is quadratic on
      // long runs of URL trailing delimiters).
      let writeIndex = 0;
      for (let readIndex = 0; readIndex < tokens.length; readIndex += 1) {
        const token = tokens[readIndex];
        if (token.consumed) continue;
        tokens[writeIndex] = token;
        writeIndex += 1;
      }
      tokens.length = writeIndex;

      const root = [];
      const stack = [root];
      const appendTo = (list, value) => {
        if (value === "") return;
        const last = list[list.length - 1];
        if (last && last.type === "text") last.value += value;
        else list.push({ type: "text", value });
      };
      for (const token of tokens) {
        if (token.type === "em_open" || token.type === "strong_open") {
          const node = {
            type: token.type === "em_open" ? "em" : "strong",
            children: [],
          };
          stack[stack.length - 1].push(node);
          stack.push(node.children);
        } else if (token.type === "em_close" || token.type === "strong_close") {
          if (stack.length > 1) stack.pop();
        } else if (token.type === "delim" || token.type === "text") {
          appendTo(stack[stack.length - 1], token.value);
        } else {
          stack[stack.length - 1].push(token);
        }
      }
      return root;
    }

    /**
     * Render the inline AST as React elements (text is escaped by React).
     * An explicit frame stack avoids blowing the call stack when emphasis is
     * nested tens of thousands of levels deep.
     */
    function renderInlineNodes(nodes, accent, theme, state) {
      const out = [];
      const frames = [{ children: out }];
      const work = [];
      const pushNodes = (list) => {
        for (let index = list.length - 1; index >= 0; index -= 1) {
          work.push({ node: list[index] });
        }
      };
      const open = (type, props, children) => {
        frames.push({ type, props, children: [] });
        work.push({ close: true });
        pushNodes(children);
      };
      pushNodes(nodes);
      while (work.length > 0) {
        const item = work.pop();
        if (item.close) {
          const frame = frames.pop();
          frames[frames.length - 1].children.push(
            h(frame.type, frame.props, ...frame.children),
          );
          continue;
        }
        const node = item.node;
        const children = frames[frames.length - 1].children;
        if (typeof node === "string") {
          children.push(node);
        } else if (node.type === "text") {
          children.push(node.value);
        } else if (node.type === "code") {
          children.push(
            h(
              "code",
              {
                key: state.key++,
                style: {
                  font: "500 10.5px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace",
                  background: theme.layer2,
                  border: `1px solid ${theme.border1}`,
                  borderRadius: 4,
                  padding: "0 3px",
                },
              },
              node.value,
            ),
          );
        } else if (node.type === "em") {
          open("em", { key: state.key++ }, node.children);
        } else if (node.type === "strong") {
          open(
            "strong",
            { key: state.key++, style: { fontWeight: 650 } },
            node.children,
          );
        } else if (node.type === "link" || node.type === "url") {
          open(
            "a",
            {
              key: state.key++,
              href: node.href,
              target: "_blank",
              rel: "noopener noreferrer",
              style: {
                color: theme.business,
                textDecoration: "underline",
              },
            },
            node.type === "link" ? node.children : [node.value],
          );
        }
      }
      return out;
    }

    /**
     * A deliberately small Markdown renderer for card bodies.
     *
     * Card bodies are Markdown written for terminals and the Web UI; the panel
     * used to print the source in a monospace box. This handles the constructs
     * cards actually use (headings, lists, task boxes, fenced/inline code,
     * emphasis, links, quotes, tables, rules) and returns React elements, so
     * text is escaped by the renderer — no `dangerouslySetInnerHTML`, no raw
     * HTML support.
     */
    function inlineMarkdown(text, accent, theme = T) {
      return renderInlineNodes(inlineMarkdownNodes(text), accent, theme, {
        key: 0,
      });
    }

    const MD_LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/u;
    const MD_HEADING = /^(#{1,6})\s+(.*)$/u;
    const MD_FENCE = /^\s*```([\w-]*)\s*$/u;
    const MD_RULE = /^\s*(---|\*\*\*|___)\s*$/u;
    const MD_TABLE_SEPARATOR =
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/u;

    function markdownBlocks(source, accent, theme = T) {
      const lines = String(source).replace(/\r\n?/gu, "\n").split("\n");
      const blocks = [];
      let index = 0;
      let key = 0;
      const paragraphStyle = { margin: "0 0 7px", lineHeight: 1.6 };
      const headingStyle = (level) => ({
        margin: level <= 2 ? "10px 0 4px" : "8px 0 3px",
        font: `650 ${level === 1 ? 15 : level === 2 ? 13.5 : 12.5}px/1.35 inherit`,
        color: theme.text,
      });
      const isBlank = (line) => line.trim() === "";
      const startsBlock = (line) =>
        MD_FENCE.test(line) ||
        MD_HEADING.test(line) ||
        MD_RULE.test(line) ||
        MD_LIST.test(line) ||
        /^\s*>/u.test(line) ||
        (line.includes("|") &&
          index + 1 < lines.length &&
          MD_TABLE_SEPARATOR.test(lines[index + 1]));

      while (index < lines.length) {
        const line = lines[index];
        if (isBlank(line)) {
          index += 1;
          continue;
        }

        const fence = MD_FENCE.exec(line);
        if (fence) {
          const code = [];
          index += 1;
          while (index < lines.length && !/^\s*```\s*$/u.test(lines[index])) {
            code.push(lines[index]);
            index += 1;
          }
          index += 1;
          blocks.push(
            h(
              "pre",
              {
                key: key++,
                style: {
                  margin: "0 0 7px",
                  padding: "7px 9px",
                  borderRadius: 6,
                  border: `1px solid ${theme.border1}`,
                  background: theme.layer2,
                  overflow: "auto",
                  maxHeight: 320,
                },
              },
              h(
                "code",
                {
                  style: {
                    font: "400 10.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace",
                    whiteSpace: "pre",
                  },
                },
                code.join("\n"),
              ),
            ),
          );
          continue;
        }

        const heading = MD_HEADING.exec(line);
        if (heading) {
          const level = Math.min(heading[1].length, 6);
          const tag = `h${level}`;
          blocks.push(
            h(
              tag,
              { key: key++, style: headingStyle(level) },
              ...inlineMarkdown(heading[2], accent, theme),
            ),
          );
          index += 1;
          continue;
        }

        if (MD_RULE.test(line)) {
          blocks.push(
            h("hr", {
              key: key++,
              style: {
                border: 0,
                borderTop: `1px solid ${theme.border2}`,
                margin: "8px 0",
              },
            }),
          );
          index += 1;
          continue;
        }

        if (
          line.includes("|") &&
          index + 1 < lines.length &&
          MD_TABLE_SEPARATOR.test(lines[index + 1])
        ) {
          const cells = (row) =>
            row
              .replace(/^\s*\|/u, "")
              .replace(/\|\s*$/u, "")
              .split("|")
              .map((cell) => cell.trim());
          const header = cells(line);
          index += 2;
          const rows = [];
          while (
            index < lines.length &&
            lines[index].includes("|") &&
            !isBlank(lines[index])
          ) {
            rows.push(cells(lines[index]));
            index += 1;
          }
          const cellStyle = {
            border: `1px solid ${theme.border1}`,
            padding: "3px 6px",
            textAlign: "left",
            verticalAlign: "top",
            font: "400 11px/1.45 inherit",
          };
          blocks.push(
            h(
              "table",
              {
                key: key++,
                style: {
                  borderCollapse: "collapse",
                  margin: "0 0 8px",
                  width: "100%",
                  tableLayout: "auto",
                },
              },
              h(
                "thead",
                null,
                h(
                  "tr",
                  null,
                  ...header.map((cell, cellIndex) =>
                    h(
                      "th",
                      {
                        key: cellIndex,
                        style: {
                          ...cellStyle,
                          background: theme.layer1,
                          fontWeight: 650,
                        },
                      },
                      ...inlineMarkdown(cell, accent, theme),
                    ),
                  ),
                ),
              ),
              h(
                "tbody",
                null,
                ...rows.map((row, rowIndex) =>
                  h(
                    "tr",
                    { key: rowIndex },
                    ...row.map((cell, cellIndex) =>
                      h(
                        "td",
                        { key: cellIndex, style: cellStyle },
                        ...inlineMarkdown(cell, accent, theme),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );
          continue;
        }

        if (/^\s*>/u.test(line)) {
          const quote = [];
          while (index < lines.length && /^\s*>/u.test(lines[index])) {
            quote.push(lines[index].replace(/^\s*>\s?/u, ""));
            index += 1;
          }
          blocks.push(
            h(
              "blockquote",
              {
                key: key++,
                style: {
                  margin: "0 0 7px",
                  padding: "2px 0 2px 9px",
                  borderLeft: `3px solid ${theme.border3}`,
                  color: theme.text2,
                },
              },
              ...markdownBlocks(quote.join("\n"), accent, theme),
            ),
          );
          continue;
        }

        const list = MD_LIST.exec(line);
        if (list) {
          const ordered = /^\d/u.test(list[2]);
          const items = [];
          while (index < lines.length) {
            const item = MD_LIST.exec(lines[index]);
            if (!item || /^\d/u.test(item[2]) !== ordered) break;
            const indent = item[1].length;
            let content = item[3];
            index += 1;
            while (
              index < lines.length &&
              /^\s{2,}\S/u.test(lines[index]) &&
              !MD_LIST.test(lines[index])
            ) {
              content += ` ${lines[index].trim()}`;
              index += 1;
            }
            const task = /^\[([ xX])\]\s+(.*)$/u.exec(content);
            const body = task === null ? content : task[2];
            items.push(
              h(
                "li",
                {
                  key: key++,
                  style: {
                    margin: "2px 0",
                    marginLeft: Math.min(indent, 4) * 4,
                  },
                },
                task === null
                  ? null
                  : h("input", {
                      type: "checkbox",
                      checked: task[1].toLowerCase() === "x",
                      disabled: true,
                      style: { margin: "0 5px 0 0", verticalAlign: "middle" },
                    }),
                ...inlineMarkdown(body, accent, theme),
              ),
            );
          }
          blocks.push(
            h(
              ordered ? "ol" : "ul",
              { key: key++, style: { margin: "0 0 7px", paddingLeft: 20 } },
              ...items,
            ),
          );
          continue;
        }

        const paragraph = [];
        while (
          index < lines.length &&
          !isBlank(lines[index]) &&
          !startsBlock(lines[index])
        ) {
          paragraph.push(lines[index].trim());
          index += 1;
        }
        blocks.push(
          h(
            "p",
            { key: key++, style: paragraphStyle },
            ...inlineMarkdown(paragraph.join(" "), accent, theme),
          ),
        );
      }
      return blocks;
    }

    function detailBlock(detail, accent, dark = false) {
      const P = dark ? DARK : T;
      if (detail === undefined || detail === null) {
        return h(
          "div",
          { style: { font: "400 11.5px/1.4 inherit", color: P.text3 } },
          "Loading card…",
        );
      }
      if (detail.status === "error") {
        return h(
          "div",
          { style: { font: "400 11.5px/1.4 inherit", color: P.danger } },
          detail.error,
        );
      }
      const fields = detail.fields ?? {};
      const chips = [];
      if (fields["parent"])
        chips.push(chip(fields["parent"], { mono: true, dark }));
      if (fields["blocked by"] && fields["blocked by"] !== "—")
        chips.push(
          chip(`blocked by ${fields["blocked by"]}`, { color: P.warn, dark }),
        );
      if (fields["created by"])
        chips.push(
          chip(`by ${fields["created by"].split(" · ")[0]}`, { dark }),
        );
      return h(
        "div",
        {
          className: dark
            ? "kp-card-detail kp-card-detail-dark"
            : "kp-card-detail",
          style: {
            display: "flex",
            flexDirection: "column",
            gap: 6,
            marginTop: 6,
            // Follow the host theme: the base surface is white in light mode
            // and the dark surface in dark mode. The column accent stays on the
            // row/border, not on the reading surface.
            background: P.base,
            border: `1px solid ${P.border1}`,
            borderRadius: 10,
            padding: "8px 9px",
          },
        },
        chips.length > 0
          ? h(
              "div",
              { style: { display: "flex", gap: 4, flexWrap: "wrap" } },
              ...chips,
            )
          : null,
        detail.body
          ? h(
              "div",
              {
                style: {
                  overflowWrap: "anywhere",
                  font: "400 12px/1.6 inherit",
                  color: P.text2,
                  maxHeight: 420,
                  overflow: "auto",
                },
              },
              ...markdownBlocks(detail.body, accent, P),
            )
          : h(
              "div",
              { style: { font: "400 11.5px/1.4 inherit", color: P.text3 } },
              "No body.",
            ),
        detail.history
          ? h(
              "details",
              { style: { font: "400 11px/1.4 inherit", color: P.text3 } },
              h("summary", { style: { cursor: "pointer" } }, "History"),
              h(
                "pre",
                {
                  style: {
                    margin: "4px 0 0",
                    whiteSpace: "pre-wrap",
                    overflowWrap: "anywhere",
                    font: "400 10.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace",
                    color: P.text3,
                    maxHeight: 180,
                    overflow: "auto",
                  },
                },
                detail.history,
              ),
            )
          : null,
      );
    }

    /** `project/subproject`, or just `project`; null when the card names none. */
    function cardScope(card) {
      if (typeof card.project !== "string" || card.project === "") return null;
      return typeof card.subproject === "string" && card.subproject !== ""
        ? `${card.project}/${card.subproject}`
        : card.project;
    }

    /**
     * One row per card, children under their umbrella when they share a column.
     *
     * A part follows its umbrella at any depth *within the same state*. A part
     * in another state (an umbrella still doing, a part already done or in
     * review) is drawn at the top of its own column and wears `⤷#parent`: the
     * columns and their counts must answer "what is in this state", not "what
     * belongs to this umbrella". A card whose umbrella is filtered out stays a
     * root too.
     */
    function rowsByState(board) {
      const sectionOf = new Map();
      for (const state of STATES)
        for (const card of board[state]) sectionOf.set(card.id, state);
      const childrenOf = new Map();
      const roots = [];
      for (const state of STATES) {
        for (const card of board[state]) {
          const parent = typeof card.parent === "number" ? card.parent : null;
          if (parent !== null && parent !== card.id && sectionOf.has(parent)) {
            const list = childrenOf.get(parent) ?? [];
            list.push(card);
            childrenOf.set(parent, list);
          } else {
            roots.push(card);
          }
        }
      }

      const updatedMs = (card) => {
        const parsed = Date.parse(card?.updatedAt ?? "");
        return Number.isFinite(parsed) ? parsed : 0;
      };
      const newestFirst = (left, right) =>
        updatedMs(right.card) - updatedMs(left.card);
      for (const list of childrenOf.values()) {
        list.sort((left, right) => updatedMs(right) - updatedMs(left));
      }

      // A group is one root plus the same-state parts drawn under it. A part in
      // another state starts a group in its own column, so every column can be
      // sorted by recency without breaking the umbrella tree it belongs to.
      const groups = new Map(STATES.map((state) => [state, []]));
      const seen = new Set();
      const build = (card, depth, parentState) => {
        if (seen.has(card.id)) return null;
        seen.add(card.id);
        const own = sectionOf.get(card.id) ?? card.state;
        const sameColumn = own === parentState;
        const node = {
          card,
          depth: sameColumn ? depth : 0,
          state: own,
          children: [],
        };
        if (!sameColumn) groups.get(own).push(node);
        for (const child of childrenOf.get(card.id) ?? []) {
          const built = build(child, node.depth + 1, own);
          if (built !== null && built.state === own) node.children.push(built);
        }
        return node;
      };

      for (const root of roots) {
        const node = build(root, 0, sectionOf.get(root.id) ?? root.state);
        if (node !== null) groups.get(node.state).push(node);
      }
      // A parent cycle leaves cards that are nobody's root; keep them visible.
      for (const state of STATES) {
        for (const card of board[state]) {
          if (seen.has(card.id)) continue;
          const node = build(card, 0, state);
          if (node !== null) groups.get(node.state).push(node);
        }
      }

      const rows = new Map(STATES.map((state) => [state, []]));
      const flatten = (node, out) => {
        out.push({ card: node.card, depth: node.depth, state: node.state });
        for (const child of node.children) flatten(child, out);
      };
      for (const state of STATES) {
        const out = rows.get(state);
        for (const group of groups.get(state).sort(newestFirst))
          flatten(group, out);
      }
      return rows;
    }

    /**
     * `⤷#38` for an orphan's umbrella, `▸4/6` for an umbrella's progress.
     * A nested row sits under its umbrella already, so it drops the first.
     */
    function hierarchySuffix(card, byId, nested) {
      const parts = [];
      if (!nested && typeof card.parent === "number")
        parts.push(`⤷#${card.parent}`);
      const children = Array.isArray(card.children) ? card.children : [];
      if (children.length > 0) {
        const resolved =
          byId === undefined
            ? []
            : children
                .map((id) => byId.get(id))
                .filter((child) => child !== undefined);
        parts.push(
          resolved.length === children.length
            ? `▸${resolved.filter((child) => child.state === "done").length}/${children.length}`
            : `▸${children.length}`,
        );
      }
      return parts.length > 0 ? parts.join(" ") : null;
    }

    /**
     * One card on one line: scope, id, title, then the right-hand marks.
     *
     * The row replaced a two-column grid of block cards; density is the point, so
     * the title never wraps (it ellipses) and everything else is a fixed-width
     * mark. Clicking still expands the card's `ukb show` body beneath the line.
     */
    function cardLine(row, options) {
      const card = row.card;
      const depth = row.depth;
      const compact = options?.compact === true;
      const dark = options?.surface === "dark";
      const P = dark ? DARK : T;
      const expanded = options?.expanded === true;
      const accent = options?.accent ?? T.text3;
      const sectionState = options?.state ?? row.state;
      const noteCount = Array.isArray(card.notes) ? card.notes.length : 0;
      const blocked = Array.isArray(card.blockedBy) ? card.blockedBy.length : 0;
      const scope = cardScope(card);
      const hierarchy = hierarchySuffix(card, options?.byId, depth > 0);
      const owner =
        row.state === "doing"
          ? `@${card.assignee ?? "unassigned"}`
          : row.state === "review"
            ? card.reviewer
              ? `→ ${card.reviewer}`
              : null
            : card.assignee
              ? `@${card.assignee}`
              : null;

      const line = h(
        "div",
        {
          key: String(card.id),
          "data-card": card.id,
          "data-depth": depth,
          className: dark ? "kp-card-line kp-card-line-dark" : "kp-card-line",
          role: "button",
          tabIndex: 0,
          title: typeof card.title === "string" ? card.title : "",
          onClick: () => options?.onToggleCard?.(card.id),
          onKeyDown: (event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              options?.onToggleCard?.(card.id);
            }
          },
          style: {
            display: "flex",
            alignItems: "center",
            gap: 6,
            minWidth: 0,
            marginLeft: depth === 0 ? 0 : 12,
            borderLeft: depth === 0 ? "none" : `1px solid ${P.border2}`,
            padding: compact ? "3px 7px" : "5px 8px",
            paddingLeft: depth === 0 ? 7 : 8,
            borderRadius: 9,
            background: expanded
              ? dark
                ? `color-mix(in srgb, ${accent} 15%, #0b1220)`
                : `color-mix(in srgb, ${accent} 9%, transparent)`
              : dark
                ? "rgba(255, 255, 255, 0.018)"
                : "transparent",
            cursor: "pointer",
            whiteSpace: "nowrap",
            overflow: "hidden",
          },
          onMouseEnter: (event) => {
            if (!expanded)
              event.currentTarget.style.background = dark
                ? DARK.hover
                : T.hover;
          },
          onMouseLeave: (event) => {
            if (!expanded)
              event.currentTarget.style.background = dark
                ? "rgba(255, 255, 255, 0.018)"
                : "transparent";
          },
        },
        row.state !== sectionState
          ? h("span", {
              title: STATE_LABEL[row.state] ?? row.state,
              style: {
                width: 6,
                height: 6,
                borderRadius: 999,
                flex: "0 0 auto",
                background: STATE_COLOR[row.state] ?? T.text3,
              },
            })
          : null,
        scope !== null
          ? h(
              "span",
              {
                "data-scope": scope,
                title: scope,
                style: {
                  flex: "0 0 auto",
                  maxWidth: 150,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  padding: "0 5px",
                  borderRadius: 5,
                  border: `1px solid ${P.border1}`,
                  background: P.layer1,
                  color: P.text2,
                  font: META_FONT,
                },
              },
              scope,
            )
          : null,
        h(
          "span",
          {
            "data-card-id": card.id,
            title: `card #${card.id}`,
            style: {
              flex: "0 0 auto",
              padding: "0 4px",
              borderRadius: 5,
              border: `1px solid color-mix(in srgb, ${accent} 30%, ${P.border1})`,
              background: `color-mix(in srgb, ${accent} 11%, transparent)`,
              color: dark ? "#c7d7ee" : P.text2,
              font: META_FONT,
              fontVariantNumeric: "tabular-nums",
            },
          },
          `#${card.id}`,
        ),
        priorityBadge(card, dark),
        h(
          "span",
          {
            style: {
              flex: "1 1 auto",
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              color: P.text,
              font: `${row.state === "doing" ? 500 : 400} ${compact ? 11.5 : 12}px/1.4 inherit`,
            },
          },
          typeof card.title === "string" ? card.title : "",
        ),
        hierarchy !== null
          ? h(
              "span",
              {
                style: {
                  flex: "0 0 auto",
                  font: META_FONT,
                  color: P.text3,
                },
              },
              hierarchy,
            )
          : null,
        blocked > 0
          ? h(
              "span",
              {
                style: {
                  flex: "0 0 auto",
                  font: META_FONT,
                  color: P.warn,
                },
              },
              `⛔${blocked}`,
            )
          : null,
        noteCount > 0
          ? h(
              "span",
              {
                style: {
                  flex: "0 0 auto",
                  font: META_FONT,
                  color: P.text3,
                },
              },
              `✎${noteCount}`,
            )
          : null,
        owner !== null
          ? h(
              "span",
              {
                style: {
                  flex: "0 0 auto",
                  font: META_FONT,
                  color: P.text2,
                },
              },
              owner,
            )
          : null,
      );

      if (!expanded) return line;
      return h(
        "div",
        {
          key: String(card.id),
          style: { display: "flex", flexDirection: "column" },
        },
        line,
        h(
          "div",
          {
            style: {
              marginLeft: depth === 0 ? 7 : 20,
              marginRight: 6,
              marginBottom: 4,
            },
          },
          detailBlock(options?.detail, accent, dark),
        ),
      );
    }

    /** A small column-footer control: page arrows and the show-all toggle. */
    function columnButton(label, action, options = {}) {
      const disabled = options.disabled === true;
      const dark = options.dark === true;
      const P = dark ? DARK : T;
      // The show-all toggle is the column's primary action, so it carries the
      // column colour; the arrows stay a neutral, legible outline.
      const accent = typeof options.accent === "string" ? options.accent : null;
      const background =
        accent === null
          ? P.layer1
          : `color-mix(in srgb, ${accent} 13%, ${P.base})`;
      return h(
        "button",
        {
          type: "button",
          "data-action": action,
          "aria-label": options.title ?? label,
          title: options.title ?? label,
          disabled,
          onClick: disabled ? undefined : options.onClick,
          style: {
            flex: "0 0 auto",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            minWidth: 20,
            height: 19,
            padding: "0 7px",
            borderRadius: 5,
            border: `1px solid ${
              accent === null
                ? P.border2
                : `color-mix(in srgb, ${accent} 42%, ${P.border1})`
            }`,
            background: disabled ? "transparent" : background,
            color: disabled
              ? P.caption
              : accent === null
                ? P.text2
                : `color-mix(in srgb, ${accent} 62%, ${P.text})`,
            font: `${accent === null ? 500 : 600} 10px/1 inherit`,
            cursor: disabled ? "default" : "pointer",
            opacity: disabled ? 0.45 : 1,
            whiteSpace: "nowrap",
          },
        },
        label,
      );
    }

    /**
     * One column: a collapsible header, one page of cards, and a footer.
     *
     * The footer replaced a dead `+N more` line. A long column now pages —
     * `‹ 1–25 / 120 ›` — and `Show all` expands the whole column, with
     * `Show less` to come back to the first page.
     */
    function section(state, rows, options) {
      const pageSize = Math.max(1, options?.limit ?? ROWS_PER_PAGE);
      const compact = options?.compact === true;
      const dark = options?.surface === "dark";
      const P = dark ? DARK : T;
      const color = STATE_COLOR[state] ?? T.text3;
      const collapsed = options?.collapsed === true;
      const shownAll = options?.shownAll === true;
      const total = rows.length;
      const pageCount = Math.max(1, Math.ceil(total / pageSize));
      const requested = Number.isFinite(options?.page) ? options.page : 0;
      const page = Math.min(Math.max(0, Math.trunc(requested)), pageCount - 1);
      const shown = shownAll
        ? rows
        : rows.slice(page * pageSize, (page + 1) * pageSize);
      const first = shown.length === 0 ? 0 : page * pageSize + 1;
      const last = shownAll ? total : page * pageSize + shown.length;
      // Only a live panel can page. A read-only surface (the ukb tool card)
      // keeps the old hint rather than rendering controls nothing handles.
      const interactive =
        typeof options?.onPage === "function" ||
        typeof options?.onToggleExpand === "function";
      const footer =
        !collapsed && total > pageSize
          ? interactive
            ? h(
                "div",
                {
                  style: {
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexWrap: "wrap",
                    gap: 4,
                    padding: "4px 2px 2px",
                    color: P.text2,
                    font: "500 10.5px/1.5 inherit",
                  },
                },
                shownAll
                  ? null
                  : columnButton("‹", "prev", {
                      disabled: page === 0,
                      dark,
                      title: `Previous page of ${STATE_LABEL[state]}`,
                      onClick: () => options?.onPage?.(state, page - 1),
                    }),
                h(
                  "span",
                  {
                    style: {
                      flex: "0 0 auto",
                      fontWeight: 600,
                      fontVariantNumeric: "tabular-nums",
                    },
                  },
                  shownAll
                    ? `All ${total} shown`
                    : `${first}–${last} / ${total}`,
                ),
                shownAll
                  ? null
                  : columnButton("›", "next", {
                      disabled: page >= pageCount - 1,
                      dark,
                      title: `Next page of ${STATE_LABEL[state]}`,
                      onClick: () => options?.onPage?.(state, page + 1),
                    }),
                h("span", {
                  style: {
                    flex: "0 0 auto",
                    width: 1,
                    height: 10,
                    margin: "0 3px",
                    background: P.border2,
                  },
                }),
                columnButton(
                  shownAll ? "Show less" : `Show all ${total}`,
                  shownAll ? "collapse" : "expand",
                  {
                    title: shownAll
                      ? `Show one page of ${STATE_LABEL[state]}`
                      : `Show all ${total} ${STATE_LABEL[state]} cards`,
                    accent: color,
                    dark,
                    onClick: () => options?.onToggleExpand?.(state),
                  },
                ),
              )
            : h(
                "div",
                {
                  style: {
                    font: "400 11px/1.4 inherit",
                    color: P.text3,
                    paddingLeft: 4,
                  },
                },
                `+${total - shown.length} more`,
              )
          : null;

      return h(
        "section",
        {
          key: state,
          className: dark ? "kp-section kp-section-dark" : "kp-section",
          style: {
            "--kp-accent": color,
            display: "flex",
            flexDirection: "column",
            borderRadius: 12,
            border: `1px solid ${P.border1}`,
            borderLeft: `3px solid ${color}`,
            background: dark
              ? DARK.card
              : `color-mix(in srgb, ${color} 4%, ${T.base})`,
            overflow: "hidden",
          },
        },
        h(
          "div",
          {
            className: dark
              ? "kp-section-head kp-section-head-dark"
              : "kp-section-head",
            onClick: () => options?.onToggleSection?.(state),
            role: "button",
            tabIndex: 0,
            title: collapsed
              ? `Show ${STATE_LABEL[state]}`
              : `Collapse ${STATE_LABEL[state]}`,
            style: {
              display: "flex",
              alignItems: "center",
              gap: 7,
              padding: "7px 10px",
              cursor: "pointer",
              background: dark
                ? `color-mix(in srgb, ${color} 10%, ${DARK.base})`
                : `color-mix(in srgb, ${color} 12%, ${T.base})`,
              borderBottom: collapsed ? "none" : `1px solid ${P.border1}`,
              position: "sticky",
              top: 0,
              zIndex: 1,
              backdropFilter: "blur(6px)",
            },
          },
          h("span", {
            style: {
              width: 8,
              height: 8,
              borderRadius: 999,
              background: color,
              flex: "0 0 auto",
            },
          }),
          h(
            "span",
            {
              style: {
                font: "700 11px/1.2 inherit",
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                color: P.text,
              },
            },
            STATE_LABEL[state] ?? state,
          ),
          h(
            "span",
            {
              style: {
                font: "600 10.5px/1 inherit",
                color: P.text,
                background: `color-mix(in srgb, ${color} 16%, transparent)`,
                border: `1px solid color-mix(in srgb, ${color} 30%, transparent)`,
                borderRadius: 999,
                padding: "1px 6px",
              },
            },
            String(rows.length),
          ),
          h("span", { style: { flex: "1 1 auto" } }),
          h(
            "span",
            { style: { font: "600 10px/1 inherit", color: P.text3 } },
            collapsed ? "▸" : "▾",
          ),
        ),
        collapsed
          ? null
          : h(
              "div",
              {
                style: {
                  display: "flex",
                  flexDirection: "column",
                  gap: compact ? 0 : 1,
                  padding: "4px 5px",
                  alignContent: "start",
                },
              },
              shown.length === 0
                ? h(
                    "div",
                    {
                      style: {
                        padding: "8px 8px",
                        borderRadius: 7,
                        border: `1px dashed ${P.border1}`,
                        color: P.caption,
                        font: "400 11.5px/1.3 inherit",
                        textAlign: "center",
                      },
                    },
                    "Empty",
                  )
                : null,
              ...shown.map((row) =>
                cardLine(row, {
                  ...options,
                  accent: color,
                  state,
                  expanded: options?.expandedId === row.card.id,
                  detail: options?.detail,
                  onToggleCard: options?.onToggleCard,
                }),
              ),
              footer,
            ),
      );
    }

    function boardView(board, options) {
      const rows = rowsByState(board);
      const byId = new Map();
      for (const state of STATES)
        for (const card of board[state]) byId.set(card.id, card);
      return h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 12 } },
        ...STATES.map((state) =>
          section(state, rows.get(state) ?? [], {
            ...options,
            byId,
            limit: options?.limit ?? ROWS_PER_PAGE,
            page: options?.pages?.[state] ?? 0,
            shownAll: options?.expandedStates?.has(state) === true,
            collapsed: options?.collapsedStates?.has(state) === true,
          }),
        ),
      );
    }

    /** A board object is `{ someday, todo, doing, review, done }` of card arrays. */
    function boardOf(value) {
      if (value === null || typeof value !== "object" || Array.isArray(value))
        return null;
      for (const state of STATES) {
        if (!Array.isArray(value[state])) return null;
      }
      return value;
    }

    /* ---------------------------------- glyphs -------------------------------- */

    /**
     * The guide's placeholder cube is only for entries without an icon. The
     * contract is `({ size?: number, className?: string })`; the guide passes a
     * size, so the glyph only needs to fill it with currentColor.
     */
    function KanbanGlyph({ size = 22, className } = {}) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          className,
          "aria-hidden": true,
          style: { display: "block" },
        },
        h("rect", {
          x: 3,
          y: 4,
          width: 5,
          height: 16,
          rx: 1.4,
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.7,
        }),
        h("rect", {
          x: 9.5,
          y: 4,
          width: 5,
          height: 10,
          rx: 1.4,
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.7,
        }),
        h("rect", {
          x: 16,
          y: 4,
          width: 5,
          height: 13,
          rx: 1.4,
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.7,
        }),
      );
    }

    /* ---------------------------------- data ---------------------------------- */

    /**
     * Candidate URLs for a Host route. The app may be served from a sub-path,
     * from `dsh-app://app/`, or with an SPA route already in `document.baseURI`;
     * the first candidate that answers JSON wins.
     */
    function routeUrls(path, params = {}) {
      const bases = [];
      try {
        bases.push(document.baseURI);
      } catch {
        /* no document base */
      }
      try {
        if (location.origin && location.origin !== "null")
          bases.push(`${location.origin}/`);
      } catch {
        /* no origin */
      }
      try {
        bases.push(location.href);
      } catch {
        /* no location */
      }
      const paths = [];
      for (const base of bases) {
        try {
          paths.push(new URL(path, base).toString());
        } catch {
          // A base that cannot be parsed simply contributes no candidate.
        }
      }
      try {
        paths.push(new URL(`/${path}`, location.origin).toString());
      } catch {
        // `file:` and similar origins have no usable origin.
      }
      return [...new Set(paths)].map((href) => {
        const url = new URL(href);
        for (const [name, value] of Object.entries(params)) {
          if (value !== null && value !== undefined && value !== "") {
            url.searchParams.set(name, String(value));
          }
        }
        return url.toString();
      });
    }

    /** The host's IANA time zone, or UTC when it cannot report one. */
    function localTimeZone() {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      } catch {
        // Keep UTC when the host cannot report its zone.
        return "UTC";
      }
    }

    /** Candidate URLs for the board route. */
    function boardUrls(project) {
      return routeUrls("api/ukb/board", { project, tz: localTimeZone() });
    }

    /** Candidate URLs for the Host-scoped live + 24h telemetry route. */
    function cockpitUrls(project, range) {
      return routeUrls("api/ukb/cockpit", {
        project,
        tz: localTimeZone(),
        pulseFrom: range?.from,
        pulseTo: range?.to,
      });
    }

    /** A host error may be a string or `{ code, message }`; never show `[object Object]`. */
    function errorText(error) {
      if (typeof error === "string") return error;
      if (error && typeof error === "object") {
        if (typeof error.message === "string" && error.message.trim() !== "")
          return error.message;
        if (typeof error.code === "string" && error.code.trim() !== "")
          return error.code;
      }
      return "request failed";
    }

    /** One JSON answer from the first candidate that speaks JSON. */
    async function readBoardJson(project) {
      const tried = [];
      for (const url of boardUrls(project)) {
        tried.push(url);
        try {
          const response = await fetch(url, {
            headers: { accept: "application/json" },
          });
          const text = await response.text();
          let body;
          try {
            body = JSON.parse(text);
          } catch {
            continue;
          }
          if (body && typeof body === "object" && body.error) {
            return { ok: false, error: errorText(body.error), tried };
          }
          if (!response.ok) continue;
          return { ok: true, body, tried };
        } catch {
          // Try the next candidate.
        }
      }
      return {
        ok: false,
        error: `no candidate answered JSON; tried ${tried.join(", ")}`,
        tried,
      };
    }

    /**
     * Scoped live + rolling 24h telemetry. The Host computes the counts for
     * `project` (all projects when omitted), so a selected project never has to
     * be reconstructed from the global board payload on the client.
     */
    async function readCockpitJson(project, range) {
      const tried = [];
      for (const url of cockpitUrls(project, range)) {
        tried.push(url);
        try {
          const response = await fetch(url, {
            headers: { accept: "application/json" },
          });
          const text = await response.text();
          let body;
          try {
            body = JSON.parse(text);
          } catch {
            continue;
          }
          if (body && typeof body === "object" && body.error) {
            return { ok: false, error: errorText(body.error), tried };
          }
          if (!response.ok) continue;
          return { ok: true, body, tried };
        } catch {
          // Try the next candidate.
        }
      }
      return {
        ok: false,
        error: `no candidate answered JSON; tried ${tried.join(", ")}`,
        tried,
      };
    }

    /** Candidate URLs for the card-detail route, same resolution as the board. */
    function cardUrls(id) {
      return routeUrls("api/ukb/card", { id });
    }

    /** `ukb show <id>` as `{ status, fields, body, history }`, or an error. */
    async function readCardJson(id) {
      const tried = [];
      for (const url of cardUrls(id)) {
        tried.push(url);
        try {
          const response = await fetch(url, {
            headers: { accept: "application/json" },
          });
          const text = await response.text();
          let body;
          try {
            body = JSON.parse(text);
          } catch {
            continue;
          }
          if (body && typeof body === "object" && body.error)
            return { ok: false, error: String(body.error) };
          if (!response.ok || typeof body.text !== "string") continue;
          return { ok: true, body };
        } catch {
          // Try the next candidate.
        }
      }
      return {
        ok: false,
        error: `no candidate answered; tried ${tried.join(", ")}`,
      };
    }

    /**
     * Ask the Host to start (or reuse) the full board UI and hand back its URL.
     *
     * One GET on `api/ukb/web`: the Host starts `ukb web` detached when no
     * server is running, opens the configured remote board when the CLI points
     * at one, or answers the server it already started. The URL carries the
     * server's per-launch token, which is why the page cannot build it itself.
     */
    async function startFullBoard() {
      const tried = [];
      for (const url of routeUrls("api/ukb/web")) {
        tried.push(url);
        try {
          const response = await fetch(url, {
            headers: { accept: "application/json" },
          });
          const text = await response.text();
          let body;
          try {
            body = JSON.parse(text);
          } catch {
            continue;
          }
          if (
            body &&
            typeof body === "object" &&
            typeof body.url === "string" &&
            body.url !== ""
          ) {
            return {
              ok: true,
              url: body.url,
              mode: typeof body.mode === "string" ? body.mode : "local",
              reused: body.reused === true,
              tried,
            };
          }
          if (body && typeof body === "object" && body.error) {
            return { ok: false, error: String(body.error), tried };
          }
          if (!response.ok) continue;
        } catch {
          // Try the next candidate.
        }
      }
      return {
        ok: false,
        error: `no candidate answered JSON; tried ${tried.join(", ")}`,
        tried,
      };
    }

    /**
     * Parse `ukb show`: a `#id title [state]` head, `key: value` lines, then an
     * indented `body:` section and whatever follows it (history).
     */
    function parseShow(text) {
      const lines = String(text).split("\n");
      const head = /^#(\d+)\s+(.*?)\s+\[([a-z]+)\]$/u.exec(lines[0] ?? "");
      const fields = {};
      const body = [];
      const history = [];
      let sectionName = "";
      for (
        let index = head === null ? 0 : 1;
        index < lines.length;
        index += 1
      ) {
        const line = lines[index];
        const field = /^([a-z][a-z ]*):\s*(.*)$/u.exec(line);
        if (field !== null) {
          sectionName = field[1];
          fields[sectionName] = field[2];
          continue;
        }
        if (sectionName === "body") body.push(line.replace(/^ {2}/u, ""));
        else if (sectionName === "history")
          history.push(line.replace(/^ {2}/u, ""));
      }
      return {
        status: "ready",
        title: head?.[2] ?? "",
        state: head?.[3] ?? "",
        fields,
        body: body.join("\n").trim(),
        history: history.join("\n").trim(),
      };
    }

    /**
     * The last successful answers survive a panel remount in this client
     * module: closing and reopening the sidebar tab draws the previous frame
     * at once and refreshes behind it, instead of holding an empty loading
     * panel for the whole CLI replay. The board has one (all-projects) slot;
     * the cockpit keeps one per scope/range key so switching project or range
     * can never present another scope's numbers.
     */
    let lastBoardFrame = null;
    const lastCockpitFrames = new Map();
    const COCKPIT_FRAME_LIMIT = 8;

    function rememberCockpitFrame(key, data, receivedAt) {
      lastCockpitFrames.delete(key);
      lastCockpitFrames.set(key, { data, receivedAt });
      while (lastCockpitFrames.size > COCKPIT_FRAME_LIMIT) {
        const oldest = lastCockpitFrames.keys().next().value;
        if (oldest === undefined) break;
        lastCockpitFrames.delete(oldest);
      }
    }

    function useBoard() {
      const [state, setState] = useState(() =>
        lastBoardFrame === null
          ? {
              status: "loading",
              board: null,
              identity: null,
              error: null,
              at: null,
            }
          : {
              status: "ready",
              board: lastBoardFrame.board,
              identity: lastBoardFrame.identity,
              error: null,
              at: lastBoardFrame.at,
            },
      );
      const [nonce, setNonce] = useState(0);
      const refresh = useCallback(() => setNonce((value) => value + 1), []);
      useEffect(() => {
        let alive = true;
        const read = async () => {
          const result = await readBoardJson(null);
          if (!alive) return;
          if (!result.ok) {
            // A failed refresh keeps the last good board on screen (its `at`
            // still tells the truth about how old it is); only a cold start
            // with nothing to show becomes the error view.
            setState((current) =>
              current.status === "ready" && current.board !== null
                ? { ...current, error: result.error }
                : {
                    status: "error",
                    board: null,
                    identity: null,
                    error: result.error,
                    at: null,
                  },
            );
            return;
          }
          const board = boardOf(result.body);
          if (board === null) {
            setState((current) =>
              current.status === "ready" && current.board !== null
                ? { ...current, error: "unexpected board payload" }
                : {
                    status: "error",
                    board: null,
                    identity: null,
                    error: "unexpected board payload",
                    at: null,
                  },
            );
            return;
          }
          const identity = result.body.identity ?? null;
          const at = Date.now();
          lastBoardFrame = { board, identity, at };
          setState({
            status: "ready",
            board,
            identity,
            error: null,
            at,
          });
        };
        void read();
        const timer = setInterval(read, 20_000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [nonce]);
      return { ...state, refresh };
    }

    /**
     * The cockpit's own telemetry for `project` (`null` = all projects).
     *
     * It polls independently of the board because the board's 20s refresh
     * keeps the same state object. A failed refresh keeps the last good answer
     * for that exact scope; it never supplies global numbers for a project.
     */
    function useCockpit(project, range, nonce = 0) {
      const scope = project ?? null;
      const key = pulseScopeKey(scope, range);
      const [state, setState] = useState(() => {
        const cached = lastCockpitFrames.get(key);
        if (cached === undefined) {
          return {
            status: "loading",
            data: null,
            error: null,
            key: null,
            targetKey: key,
            rangeLoading: false,
            receivedAt: null,
          };
        }
        return {
          status: "ready",
          data: cached.data,
          error: null,
          key,
          targetKey: key,
          rangeLoading: false,
          receivedAt: cached.receivedAt,
        };
      });
      useEffect(() => {
        let alive = true;
        // A new range keeps the current live snapshot: only a project switch
        // (or the first load) drops the whole answer, so one scope's numbers
        // can never stand in for another's. A key this module already loaded
        // before blanking starts from that frame instead of an empty panel.
        setState((current) => {
          const keepsScope =
            current.data !== null &&
            (current.data.project ?? null) === scope &&
            current.key !== null;
          if (!keepsScope) {
            const cached = lastCockpitFrames.get(key);
            if (cached !== undefined) {
              return {
                status: "ready",
                data: cached.data,
                error: null,
                key,
                targetKey: key,
                rangeLoading: false,
                receivedAt: cached.receivedAt,
              };
            }
            return {
              status: "loading",
              data: null,
              error: null,
              key: null,
              targetKey: key,
              rangeLoading: false,
              receivedAt: null,
            };
          }
          const sameRange = current.key === key;
          return {
            ...current,
            status: sameRange
              ? current.status === "error"
                ? "loading"
                : current.status
              : "loading",
            error: null,
            targetKey: key,
            rangeLoading: true,
          };
        });
        const read = async () => {
          const result = await readCockpitJson(scope, range);
          if (!alive) return;
          const receivedAt = Date.now();
          setState((current) => {
            // A late answer for a range the user already replaced must not win.
            if (current.targetKey !== key) return current;
            const keepsScope =
              current.data !== null && (current.data.project ?? null) === scope;
            if (!result.ok) {
              return {
                status: "error",
                data: keepsScope ? current.data : null,
                error: result.error,
                key: keepsScope ? current.key : null,
                targetKey: key,
                rangeLoading: false,
                receivedAt: keepsScope ? (current.receivedAt ?? null) : null,
              };
            }
            rememberCockpitFrame(key, result.body, receivedAt);
            return {
              status: "ready",
              data: result.body,
              error: null,
              key,
              targetKey: key,
              rangeLoading: false,
              receivedAt,
            };
          });
        };
        void read();
        const timer = setInterval(read, 20_000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [project, range?.from, range?.to, nonce]);
      return state;
    }

    /* -------------------------------- workspace ------------------------------- */

    /**
     * The Session's working directory, read from the slot props.
     *
     * Slot props are the only place a client plugin may read session data; the
     * sidebar tab is session-scoped, so the hook is present in the real page.
     * A host that hands over no seats still renders the panel unscoped rather
     * than blanking the slot.
     */
    function useSessionCwd(props = {}) {
      const useSessions =
        typeof props.useSessions === "function"
          ? props.useSessions
          : () => undefined;
      return useSessions((state) =>
        props.sessionId ? state.byId[props.sessionId]?.cwd : undefined,
      );
    }

    /**
     * The board project a working directory belongs to: the deepest path segment
     * that names one of the board's projects.
     *
     * Deepest, so a Session opened in `…/kanbanplus/packages/dsh` still lands on
     * `kanbanplus`; whole-segment equality only, so `kanbanplus-tools` is not
     * mistaken for `kanbanplus`. No match means "no workspace project" and the
     * panel keeps the whole board.
     *
     * The DSH workspace title can be renamed without renaming its directory, so
     * a folder that still carries a project's former name resolves to the
     * project that name became. An actual project with the old name always wins.
     *
     * @param {string | undefined} cwd
     * @param {readonly string[]} projects
     * @returns {string | null}
     */
    function projectFromWorkspace(cwd, projects) {
      if (typeof cwd !== "string" || cwd === "" || !Array.isArray(projects))
        return null;
      /** @type {Map<string, string>} */
      const known = new Map();
      for (const name of projects) {
        if (typeof name === "string" && name !== "")
          known.set(name.toLowerCase(), name);
      }
      if (known.size === 0) return null;
      const segments = cwd.split(/[\\/]+/);
      for (let index = segments.length - 1; index >= 0; index -= 1) {
        const segment = segments[index];
        if (segment === "" || segment === "." || segment === "..") continue;
        const lower = segment.toLowerCase();
        const hit = known.get(lower);
        if (hit !== undefined) return hit;
        const alias =
          lower === "using-kanban" ? known.get("kanbanplus") : undefined;
        if (alias !== undefined) return alias;
      }
      return null;
    }

    /* --------------------------------- filters -------------------------------- */

    function projectsOf(board) {
      const names = new Set();
      for (const state of STATES) {
        for (const card of board[state]) {
          if (typeof card.project === "string" && card.project !== "")
            names.add(card.project);
        }
      }
      return [...names].sort((a, b) => a.localeCompare(b));
    }

    function matches(card, filters) {
      if (filters.project !== null && card.project !== filters.project)
        return false;
      const query = filters.query.trim().toLowerCase();
      if (query !== "") {
        const haystack =
          `${card.id} ${card.title ?? ""} ${card.project ?? ""} ${card.assignee ?? ""}`.toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    }

    function applyFilters(board, filters) {
      const out = {};
      for (const state of STATES)
        out[state] = board[state].filter((card) => matches(card, filters));
      return out;
    }

    function countOf(board) {
      return STATES.reduce((sum, state) => sum + board[state].length, 0);
    }

    function readCockpitCollapsed() {
      try {
        return globalThis.localStorage?.getItem(COCKPIT_COLLAPSED_KEY) === "1";
      } catch {
        return false;
      }
    }

    function writeCockpitCollapsed(collapsed) {
      try {
        globalThis.localStorage?.setItem(
          COCKPIT_COLLAPSED_KEY,
          collapsed ? "1" : "0",
        );
      } catch {
        // Storage may be unavailable; collapse still works for this render.
      }
    }

    const PULSE_RANGE_MAX_MS = 366 * 86_400_000;

    /** The same strict ISO gate as core's `parseStrictIsoTimestamp`. */
    const STRICT_ISO_TIMESTAMP =
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

    function parseStrictIsoTimestamp(value) {
      if (typeof value !== "string") return null;
      const match = STRICT_ISO_TIMESTAMP.exec(value);
      if (match === null) return null;
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const hour = Number(match[4]);
      const minute = Number(match[5]);
      const second = match[6] === undefined ? 0 : Number(match[6]);
      const millisecond =
        match[7] === undefined ? 0 : Number(match[7].padEnd(3, "0"));
      const zone = match[8];

      let offsetMs = 0;
      if (zone !== "Z") {
        const offsetHours = Number(match[10]);
        const offsetMinutes = Number(match[11]);
        if (offsetHours > 23 || offsetMinutes > 59) return null;
        const sign = match[9] === "+" ? 1 : -1;
        offsetMs = sign * (offsetHours * 60 + offsetMinutes) * 60_000;
      }

      const probe = new Date(0);
      probe.setUTCFullYear(year, month - 1, day);
      probe.setUTCHours(hour, minute, second, millisecond);
      if (
        probe.getUTCFullYear() !== year ||
        probe.getUTCMonth() !== month - 1 ||
        probe.getUTCDate() !== day ||
        probe.getUTCHours() !== hour ||
        probe.getUTCMinutes() !== minute ||
        probe.getUTCSeconds() !== second ||
        probe.getUTCMilliseconds() !== millisecond
      ) {
        return null;
      }
      const timestamp = probe.getTime() - offsetMs;
      return Number.isFinite(timestamp) ? timestamp : null;
    }

    /** Check a range in epoch milliseconds; null means valid. */
    function pulseRangeProblem(start, end) {
      if (!Number.isFinite(start) || !Number.isFinite(end)) {
        return "Choose a valid start and end time.";
      }
      if (start >= end) return "Start must be before end.";
      if (end > Date.now()) return "End cannot be in the future.";
      if (end - start > PULSE_RANGE_MAX_MS) {
        return "Range cannot exceed 366 days.";
      }
      return null;
    }

    function readPulseRange() {
      let raw = null;
      try {
        raw = globalThis.localStorage?.getItem(PULSE_RANGE_KEY) ?? null;
      } catch {
        // Storage may be blocked; use the default 24h range.
        return null;
      }
      if (raw === null) return null;
      let value = null;
      try {
        value = JSON.parse(raw);
      } catch {
        value = null;
      }
      const from =
        value && typeof value === "object"
          ? parseStrictIsoTimestamp(value.from)
          : null;
      const to =
        value && typeof value === "object"
          ? parseStrictIsoTimestamp(value.to)
          : null;
      if (
        from === null ||
        to === null ||
        pulseRangeProblem(from, to) !== null
      ) {
        try {
          globalThis.localStorage?.removeItem?.(PULSE_RANGE_KEY);
        } catch {
          // Storage may be read-only or unavailable; the bad value is ignored.
        }
        return null;
      }
      return { from: value.from, to: value.to };
    }

    function writePulseRange(range) {
      try {
        if (range === null)
          globalThis.localStorage?.removeItem?.(PULSE_RANGE_KEY);
        else
          globalThis.localStorage?.setItem(
            PULSE_RANGE_KEY,
            JSON.stringify(range),
          );
      } catch {
        // The selected range still works for this render.
      }
    }

    function localInputValue(iso) {
      const date = new Date(iso);
      if (!Number.isFinite(date.getTime())) return "";
      return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
        .toISOString()
        .slice(0, 16);
    }

    function validatePulseRange(from, to) {
      return pulseRangeProblem(Date.parse(from), Date.parse(to));
    }

    /** The scope + range a cockpit answer belongs to; also the request key. */
    function pulseScopeKey(project, range) {
      return `${project ?? ""}\u0000${range?.from ?? ""}\u0000${range?.to ?? ""}`;
    }

    /* ------------------------------- full board ------------------------------- */

    /**
     * The only board URLs this panel may navigate to or render as a link: an
     * absolute http(s) URL. `new URL` without a base rejects relative values,
     * and the protocol check rejects `mailto:` / `javascript:` from a remote
     * board configuration before they can reach `location.href` or an anchor.
     * Requiring an explicit `//` authority rejects scheme-only forms such as
     * `http:board.example.test/board`, which `new URL` accepts but a browser
     * would resolve as a relative path. The returned value is the parsed href,
     * so callers open and render exactly what passed validation.
     */
    function validateFullBoardUrl(raw) {
      if (typeof raw !== "string" || raw.trim() === "") {
        return { ok: false, error: "the full board URL is missing" };
      }
      const url = raw.trim();
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return {
          ok: false,
          error: "the full board URL is not an absolute http(s) URL",
        };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return {
          ok: false,
          error: `the full board URL must be an absolute http(s) URL (got ${parsed.protocol})`,
        };
      }
      if (!/^https?:\/\//i.test(url)) {
        return {
          ok: false,
          error:
            "the full board URL must use http:// or https://, not a scheme-only form",
        };
      }
      if (parsed.host === "") {
        return {
          ok: false,
          error: "the full board URL has no host",
        };
      }
      return { ok: true, url: parsed.href };
    }

    /** Whether the tab opened at click time can still be navigated. */
    function tabUsable(tab) {
      if (tab === null || tab === undefined) return false;
      try {
        return tab.closed !== true;
      } catch {
        return false;
      }
    }

    /** A blank tab opened inside the click handler, or null when blocked. */
    function openBlankTab() {
      try {
        return typeof window === "undefined" ||
          typeof window.open !== "function"
          ? null
          : window.open("about:blank", "_blank");
      } catch {
        return null;
      }
    }

    /** Whether this window is DSH Desktop's preload-marked shell. */
    function isDshDesktop() {
      return (
        typeof window !== "undefined" &&
        window.dshDesktop !== null &&
        typeof window.dshDesktop === "object" &&
        window.dshDesktop.protocolVersion === 1
      );
    }

    /**
     * Open an already-resolved board URL directly.
     *
     * DSH Desktop's Electron window denies `window.open("about:blank")`, so the
     * pre-opened-tab path cannot rely on a blank tab there. For an http(s) URL
     * the Desktop host instead hands it to the system browser and still returns
     * null; its preload marks the shell so that dispatch is not mistaken for a
     * popup block. Because null is never a block signal there, Desktop opens
     * with `noopener,noreferrer`. An ordinary browser returns a WindowProxy on
     * success and null only when blocked: `noopener` (and `noreferrer`, which
     * implies it) would turn success into null as well, so that path opens
     * without them and clears `opener` immediately afterwards instead.
     */
    function openUrlTab(url) {
      if (typeof window === "undefined" || typeof window.open !== "function")
        return false;
      const validated = validateFullBoardUrl(url);
      if (!validated.ok) return false;
      const desktop = isDshDesktop();
      let tab = null;
      try {
        tab = desktop
          ? window.open(validated.url, "_blank", "noopener,noreferrer")
          : window.open(validated.url, "_blank");
      } catch {
        return false;
      }
      if (tab) {
        try {
          tab.opener = null;
        } catch {
          // Cross-origin WindowProxy may refuse this optional hardening.
        }
        return true;
      }
      return desktop;
    }

    /**
     * Send a synchronous blank tab to `url`.
     *
     * A programmatic `<a>.click()` cannot tell whether the browser actually
     * opened a tab, so it is not a success signal: when there is no tab to
     * navigate, the caller shows a real link for the user to click instead.
     */
    function openInTab(tab, url) {
      if (!tabUsable(tab)) return false;
      const validated = validateFullBoardUrl(url);
      if (!validated.ok) return false;
      try {
        tab.opener = null;
        tab.location.href = validated.url;
        return true;
      } catch {
        // A navigation the browser refused: close what is left and let the
        // caller try the direct open before offering a clickable fallback.
        closeTab(tab);
        return false;
      }
    }

    /**
     * Use the pre-opened tab when it is still usable, otherwise try one direct
     * open of the resolved URL. A tab closed while the request was in flight, a
     * failed navigation and a missing tab all take the same direct retry; only
     * when that is blocked too does the caller offer the fallback link.
     */
    function openBoardTab(tab, url) {
      if (tabUsable(tab)) {
        if (openInTab(tab, url)) return true;
      } else {
        closeTab(tab);
      }
      return openUrlTab(url);
    }

    function closeTab(tab) {
      try {
        tab?.close?.();
      } catch {
        // The tab is the host's; it may already be gone.
      }
    }

    /* --------------------------------- cockpit -------------------------------- */

    const COCKPIT_STYLE_ID = "kp-cockpit-style";

    // Port of the Web Insights v3 cockpit, scoped under `.kp-cockpit` so it
    // neither inherits nor leaks styles in the Host sidebar. The container
    // query collapses the four-tile rows by the sidebar's real width instead
    // of the window width.
    const COCKPIT_CSS = `
.kp-board-shell {
  position: relative;
  isolation: isolate;
  container-type: inline-size;
  container-name: kp-board;
  --kp-muted-text: var(--dsw-alias-label-secondary, #94a3b8);
  --kp-accent-text: ${panelTextColor("var(--dsw-alias-brand-primary, #38bdf8)")};
  --kp-success-text: ${panelTextColor("var(--dsw-alias-state-success-primary, #22c55e)")};
  --kp-warn-text: ${panelTextColor("var(--dsw-alias-state-warn-primary, #f59e0b)")};
  --kp-danger-text: ${panelTextColor("var(--dsw-alias-state-error-primary, #ef4444)")};
  background:
    radial-gradient(ellipse 80% 32% at 12% 0%, color-mix(in srgb, var(--dsw-alias-brand-primary, #6366f1) 16%, transparent), transparent 72%),
    radial-gradient(ellipse 65% 24% at 92% 4%, color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 8%, transparent), transparent 70%),
    var(--dsw-alias-bg-base, #080d18);
  scrollbar-color: color-mix(in srgb, var(--dsw-alias-label-secondary, #94a3b8) 28%, transparent) transparent;
}
.kp-board-shell .kp-console {
  position: relative;
  margin: 12px 12px 0;
  padding: 12px 12px 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.2));
  border-radius: 16px;
  background:
    radial-gradient(ellipse 70% 100% at 0% 0%, color-mix(in srgb, var(--dsw-alias-brand-primary, #6366f1) 16%, transparent), transparent 68%),
    linear-gradient(180deg, var(--dsw-alias-bg-layer-2, rgba(18, 27, 46, 0.96)), var(--dsw-alias-bg-layer-1, rgba(10, 16, 29, 0.96)));
  box-shadow: 0 16px 34px rgba(15, 23, 42, 0.16), inset 0 1px 0 color-mix(in srgb, var(--dsw-alias-label-primary, #fff) 6%, transparent);
}
.kp-board-shell .kp-console-head {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.kp-board-shell .kp-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
.kp-board-shell .kp-theme-toggle {
  color: var(--kp-accent-text, var(--dsw-alias-brand-primary, #7dd3fc)) !important;
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #7dd3fc) 28%, transparent) !important;
  white-space: nowrap;
}
.kp-board-shell .kp-brand {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  flex: 1 1 auto;
}
.kp-board-shell .kp-brand-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  flex: 0 0 auto;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #7dd3fc) 32%, transparent);
  border-radius: 10px;
  background: linear-gradient(145deg, color-mix(in srgb, var(--dsw-alias-brand-primary, #38bdf8) 20%, transparent), color-mix(in srgb, var(--dsw-alias-brand-primary, #4f46e5) 22%, transparent));
  color: var(--dsw-alias-brand-primary, #bae6fd);
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--dsw-alias-label-primary, #fff) 10%, transparent), 0 0 18px color-mix(in srgb, var(--dsw-alias-brand-primary, #38bdf8) 10%, transparent);
}
.kp-board-shell .kp-brand-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.kp-board-shell .kp-brand-title {
  color: var(--dsw-alias-label-primary, #f8fafc);
  font-size: 14px;
  font-weight: 750;
  line-height: 1.15;
  letter-spacing: -0.015em;
}
.kp-board-shell .kp-brand-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--kp-muted-text, var(--dsw-alias-label-tertiary, #8194b1));
  font-size: 10.5px;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}
.kp-board-shell .kp-brand-meta i {
  width: 3px;
  height: 3px;
  flex: 0 0 auto;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3, #475569);
}
.kp-board-shell .kp-fullboard {
  flex: 0 0 auto;
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #7dd3fc) 28%, transparent) !important;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #38bdf8) 8%, transparent) !important;
  color: var(--kp-accent-text, var(--dsw-alias-brand-primary, #bae6fd)) !important;
}
.kp-board-shell .kp-fullboard:hover {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #7dd3fc) 50%, transparent) !important;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #38bdf8) 15%, transparent) !important;
}
.kp-board-shell .kp-filterbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(148, 163, 184, 0.12));
}
.kp-board-shell .kp-search { flex: 1 1 100% !important; }
.kp-board-shell .kp-project-filter {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1 1 auto;
  justify-content: flex-end;
}
.kp-board-shell .kp-project-label {
  margin-right: 2px;
  color: var(--kp-muted-text, var(--dsw-alias-label-tertiary, #8194b1)) !important;
  font-size: 9px !important;
  font-weight: 700 !important;
  letter-spacing: 0.09em !important;
}
.kp-board-shell .kp-search label {
  transition: border-color 120ms ease, background 120ms ease;
}
.kp-board-shell .kp-search label:focus-within {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #7dd3fc) 52%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #38bdf8) 7%, transparent);
}
.kp-board-shell .kp-board-scroll {
  scrollbar-color: color-mix(in srgb, var(--dsw-alias-label-secondary, #94a3b8) 28%, transparent) transparent;
}
.kp-board-shell .kp-section-dark,
.kp-board-shell[data-kp-theme="dark"] .kp-section {
  border-color: var(--dsw-alias-border-l1, rgba(148, 163, 184, 0.15)) !important;
  border-left-color: var(--kp-accent) !important;
  background: linear-gradient(180deg, var(--dsw-alias-bg-layer-2, rgba(17, 26, 44, 0.82)), var(--dsw-alias-bg-layer-1, rgba(10, 16, 29, 0.82))) !important;
  box-shadow: 0 10px 24px rgba(15, 23, 42, 0.12), inset 0 1px 0 color-mix(in srgb, var(--dsw-alias-label-primary, #fff) 2.5%, transparent);
}
.kp-board-shell .kp-section-head-dark,
.kp-board-shell[data-kp-theme="dark"] .kp-section-head {
  background: linear-gradient(90deg, color-mix(in srgb, var(--kp-accent) 13%, transparent), var(--dsw-alias-bg-layer-1, rgba(148, 163, 184, 0.035))) !important;
  border-bottom-color: var(--dsw-alias-border-l1, rgba(148, 163, 184, 0.12)) !important;
}
.kp-board-shell .kp-section-head-dark:hover,
.kp-board-shell[data-kp-theme="dark"] .kp-section-head:hover {
  background: linear-gradient(90deg, color-mix(in srgb, var(--kp-accent) 18%, transparent), var(--dsw-alias-interactive-bg-hover, rgba(148, 163, 184, 0.06))) !important;
}
.kp-board-shell .kp-card-line-dark,
.kp-board-shell[data-kp-theme="dark"] .kp-card-line {
  border: 1px solid transparent;
  transition: background 120ms ease, border-color 120ms ease, transform 120ms ease;
}
.kp-board-shell .kp-card-line-dark:hover,
.kp-board-shell[data-kp-theme="dark"] .kp-card-line:hover {
  border-color: var(--dsw-alias-border-l1, rgba(148, 163, 184, 0.14));
  background: var(--dsw-alias-interactive-bg-hover, rgba(148, 163, 184, 0.08)) !important;
}
.kp-board-shell .kp-card-line-dark:focus-visible,
.kp-board-shell[data-kp-theme="dark"] .kp-card-line:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--kp-accent) 72%, var(--dsw-alias-label-primary, white));
  outline-offset: 1px;
}
.kp-board-shell .kp-card-detail-dark,
.kp-board-shell[data-kp-theme="dark"] .kp-card-detail {
  border-color: var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.16)) !important;
  background: var(--dsw-alias-bg-base, rgba(2, 6, 23, 0.52)) !important;
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--dsw-alias-label-primary, #fff) 2.5%, transparent);
}
@container kp-board (max-width: 340px) {
  .kp-board-shell .kp-project-label { display: none !important; }
  .kp-board-shell .kp-project-filter { justify-content: flex-start; }
}
.kp-cockpit {
  box-sizing: border-box;
  margin-bottom: 10px;
  padding: 0;
  min-width: 0;
  color: var(--dsw-alias-label-primary, #f8fafc);
  font-family: inherit;
  container-type: inline-size;
  container-name: kp-cockpit;
}
.kp-cockpit * { box-sizing: border-box; }
.kp-cockpit .kp-panel {
  position: relative;
  padding: 22px 24px 20px;
  border-radius: 18px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.22));
  background:
    radial-gradient(ellipse 55% 60% at 14% 0%, color-mix(in srgb, var(--dsw-alias-brand-primary, #4f46e5) 24%, transparent), transparent 65%),
    radial-gradient(ellipse 45% 55% at 88% 10%, color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 17%, transparent), transparent 60%),
    linear-gradient(180deg, var(--dsw-alias-bg-layer-2, #0d1323) 0%, var(--dsw-alias-bg-layer-1, #090e1a) 100%);
  box-shadow: 0 18px 40px rgba(15, 23, 42, 0.14), inset 0 1px 0 color-mix(in srgb, var(--dsw-alias-label-primary, #fff) 8%, transparent);
  color: var(--dsw-alias-label-primary, #f8fafc);
}
.kp-cockpit .kp-panel.is-collapsed { padding: 10px 14px; }
.kp-cockpit .kp-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
  min-height: 32px;
  padding-right: 44px;
  padding-bottom: 14px;
  margin-bottom: 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(148, 163, 184, 0.14));
}
.kp-cockpit .kp-panel.is-collapsed .kp-head {
  padding-bottom: 0;
  margin-bottom: 0;
  border-bottom: 0;
}
.kp-cockpit .kp-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  min-width: 0;
}
.kp-cockpit .kp-live-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #34d399;
  box-shadow: 0 0 0 4px rgba(52, 211, 153, 0.18), 0 0 12px #34d399;
  flex-shrink: 0;
  animation: kp-live-glow 2.4s ease-in-out infinite;
}
.kp-cockpit .kp-live-dot.kp-dot-board {
  background: #94a3b8;
  box-shadow: 0 0 0 4px rgba(148, 163, 184, 0.16);
  animation: none;
}
.kp-cockpit .kp-live-dot.kp-dot-stale {
  background: #fbbf24;
  box-shadow: 0 0 0 4px rgba(251, 191, 36, 0.16);
  animation: none;
}
.kp-cockpit .kp-live-dot.kp-dot-pending {
  background: #38bdf8;
  box-shadow: 0 0 0 4px rgba(56, 189, 248, 0.16);
  animation: none;
}
.kp-cockpit .kp-live-dot.kp-dot-empty {
  background: #64748b;
  box-shadow: 0 0 0 4px rgba(100, 116, 139, 0.18);
  animation: none;
}
@keyframes kp-live-glow {
  0%, 100% { box-shadow: 0 0 0 4px rgba(52, 211, 153, 0.18), 0 0 12px #34d399; }
  50% { box-shadow: 0 0 0 7px rgba(52, 211, 153, 0.07), 0 0 18px #34d399; }
}
.kp-cockpit .kp-heading {
  margin: 0;
  font-size: 16px;
  line-height: 1.25;
  font-weight: 750;
  letter-spacing: -0.015em;
  color: var(--dsw-alias-label-primary, #f8fafc);
}
.kp-cockpit .kp-head-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 5px 9px;
}
.kp-cockpit .kp-source-chip {
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--kp-status-source-text) 30%, transparent);
  background: var(--kp-status-source-bg);
  color: var(--kp-status-source-text);
  font-size: 10.5px;
  font-weight: 650;
  white-space: nowrap;
}
.kp-cockpit .kp-updated {
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--kp-status-updated-bg);
  color: var(--kp-status-updated-text);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.kp-cockpit .kp-live-note {
  margin: 0 0 12px;
  padding: 8px 11px;
  border: 1px solid color-mix(in srgb, var(--kp-status-note-text) 34%, transparent);
  border-radius: 9px;
  background: var(--kp-status-note-bg);
  color: var(--kp-status-note-text);
  font: 500 11.5px/1.45 inherit;
}
.kp-cockpit .kp-collapse {
  position: absolute;
  top: 12px;
  right: 12px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--kp-muted-text, var(--dsw-alias-label-secondary, #94a3b8));
  font-size: 16px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
}
.kp-cockpit .kp-panel.is-collapsed .kp-collapse {
  top: 8px;
  right: 8px;
}
.kp-cockpit .kp-collapse:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(148, 163, 184, 0.12));
  color: var(--dsw-alias-label-primary, #e2e8f0);
}
.kp-cockpit .kp-range {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 8px;
  margin-bottom: 14px;
}
.kp-cockpit .kp-range label {
  display: flex;
  flex: 1 1 150px;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  color: var(--dsw-alias-label-secondary, #94a3b8);
  font-size: 10.5px;
  font-weight: 600;
}
.kp-cockpit .kp-range input {
  width: 100%;
  min-width: 0;
  padding: 6px 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.24));
  border-radius: 7px;
  outline: none;
  background: var(--dsw-alias-bg-base, rgba(2, 6, 23, 0.55));
  color: var(--dsw-alias-label-primary, #e2e8f0);
  font: 500 11px/1.2 inherit;
  color-scheme: inherit;
}
.kp-cockpit .kp-range input:focus { border-color: var(--dsw-alias-brand-primary, #38bdf8); }
.kp-cockpit .kp-range-apply,
.kp-cockpit .kp-range-reset {
  height: 29px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.24));
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-1, rgba(148, 163, 184, 0.1));
  color: var(--dsw-alias-label-primary, #cbd5e1);
  font: 600 11px/1 inherit;
  cursor: pointer;
}
.kp-cockpit .kp-range-apply { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #38bdf8) 40%, transparent); color: var(--kp-accent-text, var(--dsw-alias-brand-primary, #7dd3fc)); }
.kp-cockpit .kp-range-error {
  flex: 1 1 100%;
  color: var(--kp-danger-text, var(--dsw-alias-state-error-primary, #fca5a5));
  font-size: 11px;
}
.kp-cockpit .kp-history-message {
  margin: 0;
  color: var(--dsw-alias-label-secondary, #94a3b8);
  font: 500 11.5px/1.5 inherit;
}
.kp-cockpit .kp-history-state .kp-history-message {
  padding: 10px 12px;
  border: 1px dashed var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.24));
  border-radius: 9px;
}
.kp-cockpit .kp-history-state[data-history-state="error"] .kp-history-message {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f87171) 35%, transparent);
  color: var(--kp-danger-text, var(--dsw-alias-state-error-primary, #fca5a5));
}
.kp-cockpit .kp-history-error {
  margin: 0 0 10px;
  color: var(--kp-danger-text, var(--dsw-alias-state-error-primary, #fca5a5));
  font-size: 11px;
}
.kp-cockpit .kp-row-block { margin-bottom: 12px; }
.kp-cockpit .kp-row-tag {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 7px;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--kp-status-muted-bg);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--kp-status-muted-text);
}
.kp-cockpit .kp-row-tag i {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 2px;
}
.kp-cockpit .kp-row-live {
  display: grid;
  grid-template-columns: 2.35fr 1fr 1fr 1fr;
  gap: 11px;
}
.kp-cockpit .kp-row-24h {
  display: grid;
  grid-template-columns: 1.25fr 1fr 1fr 1fr;
  gap: 11px;
}
.kp-cockpit .kp-stat {
  min-width: 0;
  padding: 13px 15px;
  border-radius: 13px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(148, 163, 184, 0.15));
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #fff) 4.5%, transparent);
}
.kp-cockpit .kp-hero-agents {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #818cf8) 38%, transparent);
  background: linear-gradient(125deg, color-mix(in srgb, var(--dsw-alias-brand-primary, #4f46e5) 20%, transparent) 0%, color-mix(in srgb, var(--dsw-alias-brand-primary, #38bdf8) 8%, transparent) 55%, color-mix(in srgb, var(--dsw-alias-label-primary, #fff) 4%, transparent) 100%);
}
.kp-cockpit .kp-hero-done {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #34d399) 38%, transparent);
  background: linear-gradient(125deg, color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 20%, transparent) 0%, color-mix(in srgb, var(--dsw-alias-state-success-primary, #34d399) 6%, transparent) 65%, color-mix(in srgb, var(--dsw-alias-label-primary, #fff) 3.5%, transparent) 100%);
}
.kp-cockpit .kp-stat-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.kp-cockpit .kp-stat-label,
.kp-cockpit .kp-stat-note {
  display: block;
  font-size: 11.5px;
  line-height: 1.35;
  color: var(--dsw-alias-label-secondary, #94a3b8);
}
.kp-cockpit .kp-stat-note {
  margin-top: 3px;
  font-variant-numeric: tabular-nums;
}
.kp-cockpit .kp-stat-value {
  display: block;
  margin-top: 5px;
  font-size: 32px;
  line-height: 1.1;
  font-weight: 800;
  letter-spacing: -0.03em;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, #ffffff);
}
.kp-cockpit .kp-emerald { color: var(--kp-success-text, var(--dsw-alias-state-success-primary, #34d399)); }
.kp-cockpit .kp-sky { color: var(--kp-accent-text, var(--dsw-alias-brand-primary, #38bdf8)); }
.kp-cockpit .kp-violet { color: color-mix(in srgb, var(--dsw-alias-brand-primary, #a78bfa) 70%, var(--dsw-alias-label-primary, #c4b5fd)); }
.kp-cockpit .kp-pill {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  white-space: nowrap;
}
.kp-cockpit .kp-pill-emerald {
  background: var(--kp-status-runtime-bg);
  color: var(--kp-status-runtime-text);
  border: 1px solid color-mix(in srgb, var(--kp-status-runtime-text) 30%, transparent);
}
.kp-cockpit .kp-pill-sky {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #38bdf8) 14%, transparent);
  color: var(--kp-accent-text, var(--dsw-alias-brand-primary, #7dd3fc));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #38bdf8) 28%, transparent);
}
.kp-cockpit .kp-pill-violet {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #a78bfa) 15%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-brand-primary, #a78bfa) 70%, var(--dsw-alias-label-primary, #c4b5fd));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #a78bfa) 28%, transparent);
}
.kp-cockpit .kp-pill-board {
  background: var(--kp-status-board-bg);
  color: var(--kp-status-board-text);
  border: 1px solid color-mix(in srgb, var(--kp-status-board-text) 26%, transparent);
}
.kp-cockpit .kp-pill-stale {
  background: var(--kp-status-stale-bg);
  color: var(--kp-status-stale-text);
  border: 1px solid color-mix(in srgb, var(--kp-status-stale-text) 32%, transparent);
}
.kp-cockpit .kp-pill-pending {
  background: var(--kp-status-pending-bg);
  color: var(--kp-status-pending-text);
  border: 1px solid color-mix(in srgb, var(--kp-status-pending-text) 28%, transparent);
}
.kp-cockpit .kp-pill-empty {
  background: var(--kp-status-empty-bg);
  color: var(--kp-status-empty-text);
  border: 1px solid color-mix(in srgb, var(--kp-status-empty-text) 24%, transparent);
}
.kp-cockpit .kp-agents-layout {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-top: 6px;
  min-width: 0;
}
.kp-cockpit .kp-agents-summary { white-space: nowrap; min-width: 0; }
.kp-cockpit .kp-model-pills {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(108px, 100%), 1fr));
  flex: 1 1 260px;
  gap: 7px;
  min-width: 0;
  max-width: 100%;
}
.kp-cockpit .kp-model-area {
  display: flex;
  flex: 1 1 260px;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
}
.kp-cockpit .kp-model-area .kp-model-pills {
  flex: 1 1 auto;
}
.kp-cockpit .kp-model-source {
  align-self: flex-start;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--kp-status-muted-bg);
  color: var(--kp-status-muted-text);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
.kp-cockpit .kp-model-source-empty {
  align-self: flex-start;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--kp-status-muted-bg);
  color: var(--kp-status-muted-text);
  font-size: 11px;
}
.kp-cockpit .kp-model-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 5px 9px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.22));
  background: var(--dsw-alias-bg-layer-2, rgba(15, 23, 42, 0.68));
}
.kp-cockpit .kp-model-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #34d399;
  box-shadow: 0 0 6px #34d399;
  flex-shrink: 0;
}
.kp-cockpit .kp-model-icon {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}
.kp-cockpit .kp-model-name {
  font-size: 11px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #cbd5e1);
  white-space: nowrap;
}
.kp-cockpit .kp-model-count {
  margin-left: auto;
  font-size: 14px;
  font-weight: 800;
  color: var(--dsw-alias-label-primary, #ffffff);
  font-variant-numeric: tabular-nums;
}
.kp-cockpit .kp-scatter-box {
  margin-top: 14px;
  padding: 14px 16px 10px;
  border-radius: 14px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(148, 163, 184, 0.14));
  background: var(--dsw-alias-bg-base, rgba(2, 6, 23, 0.46));
}
.kp-cockpit .kp-scatter-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  margin-bottom: 4px;
}
.kp-cockpit .kp-scatter-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
}
.kp-cockpit .kp-scatter-title {
  margin-right: 4px;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--dsw-alias-label-primary, #e2e8f0);
}
.kp-cockpit .kp-scatter-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.24));
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #fff) 6%, transparent);
  color: var(--dsw-alias-label-primary, #e2e8f0);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.4;
  cursor: pointer;
  transition: opacity 120ms ease, border-color 120ms ease;
}
.kp-cockpit .kp-scatter-pill:hover { border-color: color-mix(in srgb, var(--dsw-alias-label-primary, #fff) 42%, transparent); }
.kp-cockpit .kp-scatter-pill.kp-off {
  opacity: 0.36;
  background: transparent;
  border-style: dashed;
}
.kp-cockpit .kp-scatter-pill i {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.kp-cockpit .kp-scatter-pill-cnt {
  color: var(--dsw-alias-label-secondary, #94a3b8);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.kp-cockpit .kp-scatter-hint {
  font-size: 11px;
  color: var(--kp-muted-text, var(--dsw-alias-label-tertiary, #64748b));
}
.kp-cockpit .kp-scatter-empty {
  margin: 20px 0;
  text-align: center;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary, #94a3b8);
}
.kp-cockpit .kp-scatter-wrap { position: relative; }
.kp-cockpit .kp-pulse-svg {
  display: block;
  width: 100%;
  height: auto;
  overflow: visible;
}
.kp-cockpit .kp-scatter-grid {
  stroke: color-mix(in srgb, var(--dsw-alias-label-secondary, #94a3b8) 11%, transparent);
  stroke-width: 1;
}
.kp-cockpit .kp-scatter-now {
  stroke: color-mix(in srgb, var(--dsw-alias-label-secondary, #94a3b8) 32%, transparent);
  stroke-width: 1;
  stroke-dasharray: 4 4;
}
.kp-cockpit .kp-scatter-axis {
  stroke: color-mix(in srgb, var(--dsw-alias-label-secondary, #94a3b8) 14%, transparent);
  stroke-width: 1;
  stroke-dasharray: 2 4;
}
.kp-cockpit .kp-scatter-tick {
  fill: var(--kp-muted-text, var(--dsw-alias-label-tertiary, #64748b));
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.kp-cockpit .kp-scatter-runtime-tick {
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  opacity: 0.86;
}
.kp-cockpit .kp-scatter-dot { cursor: pointer; outline: none; }
.kp-cockpit .kp-scatter-dot:focus-visible .kp-scatter-core {
  stroke: var(--dsw-alias-label-primary, #ffffff);
  stroke-width: 1.8;
}
.kp-cockpit .kp-scatter-core {
  stroke: color-mix(in srgb, var(--dsw-alias-bg-base, #0f172a) 60%, transparent);
  stroke-width: 1;
  transition: r 100ms ease, stroke-width 100ms ease;
}
.kp-cockpit .kp-scatter-dot:hover .kp-scatter-core,
.kp-cockpit .kp-scatter-dot:focus-visible .kp-scatter-core {
  stroke: var(--dsw-alias-label-primary, #ffffff);
  stroke-width: 1.8;
}
.kp-cockpit .kp-scatter-tooltip {
  position: fixed;
  z-index: 1000;
  width: 300px;
  max-width: calc(100vw - 16px);
  padding: 11px 13px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #34d399) 45%, transparent);
  background: var(--kp-tip-surface, var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-2, rgba(15, 23, 42, 0.95))));
  box-shadow: 0 14px 36px rgba(15, 23, 42, 0.24);
  color: var(--kp-tip-text, var(--dsw-alias-label-primary, #f8fafc));
  pointer-events: auto;
}
.kp-cockpit .kp-tip-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 5px;
}
.kp-cockpit .kp-tip-id {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  font-weight: 700;
  color: var(--kp-tip-muted, var(--dsw-alias-label-secondary, #94a3b8));
}
.kp-cockpit .kp-tip-proj {
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--kp-tip-proj-bg, color-mix(in srgb, var(--dsw-alias-brand-primary, #38bdf8) 16%, transparent));
  color: var(--kp-tip-proj-text, var(--kp-accent-text, var(--dsw-alias-brand-primary, #7dd3fc)));
  font-size: 10.5px;
  font-weight: 600;
}
.kp-cockpit .kp-tip-title {
  margin-bottom: 7px;
  font-size: 12.5px;
  font-weight: 650;
  line-height: 1.4;
  color: var(--kp-tip-text, var(--dsw-alias-label-primary, #f8fafc));
  overflow-wrap: anywhere;
}
.kp-cockpit .kp-tip-flow {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 7px;
  font-size: 11px;
  font-weight: 700;
}
.kp-cockpit .kp-tip-state {
  padding: 2px 7px;
  border-radius: 5px;
  background: var(--kp-tip-state-bg, color-mix(in srgb, var(--dsw-alias-label-secondary, #94a3b8) 18%, transparent));
  color: var(--kp-tip-state-text, var(--dsw-alias-label-primary, #e2e8f0));
}
.kp-cockpit .kp-tip-to-done {
  background: var(--kp-tip-done-bg, color-mix(in srgb, var(--dsw-alias-state-success-primary, #34d399) 18%, transparent));
  color: var(--kp-tip-done-text, var(--kp-success-text, var(--dsw-alias-state-success-primary, #6ee7b7)));
}
.kp-cockpit .kp-tip-to-review {
  background: var(--kp-tip-review-bg, color-mix(in srgb, var(--dsw-alias-brand-primary, #a78bfa) 18%, transparent));
  color: var(--kp-tip-review-text, color-mix(in srgb, var(--dsw-alias-brand-primary, #a78bfa) 70%, var(--dsw-alias-label-primary, #c4b5fd)));
}
.kp-cockpit .kp-tip-to-doing {
  background: var(--kp-tip-doing-bg, color-mix(in srgb, var(--dsw-alias-brand-primary, #38bdf8) 18%, transparent));
  color: var(--kp-tip-doing-text, var(--kp-accent-text, var(--dsw-alias-brand-primary, #7dd3fc)));
}
.kp-cockpit .kp-tip-arrow { color: var(--kp-tip-muted, var(--kp-muted-text, var(--dsw-alias-label-tertiary, #64748b))); }
.kp-cockpit .kp-tip-foot {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.16));
  font-size: 10.5px;
  color: var(--kp-tip-muted, var(--dsw-alias-label-secondary, #94a3b8));
}
@container kp-cockpit (max-width: 760px) {
  .kp-cockpit .kp-row-live,
  .kp-cockpit .kp-row-24h { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .kp-cockpit .kp-hero-agents { grid-column: span 2; }
  .kp-cockpit .kp-agents-layout { flex-wrap: wrap; align-items: flex-start; }
}
@container kp-cockpit (max-width: 460px) {
  .kp-cockpit .kp-row-live,
  .kp-cockpit .kp-row-24h { grid-template-columns: minmax(0, 1fr); }
  .kp-cockpit .kp-hero-agents { grid-column: auto; }
  .kp-cockpit .kp-model-pills { grid-template-columns: minmax(0, 1fr); }
  .kp-cockpit .kp-panel { padding: 18px 16px 16px; }
  .kp-cockpit .kp-heading { font-size: 15px; }
}
@media (max-width: 760px) {
  .kp-cockpit .kp-row-live,
  .kp-cockpit .kp-row-24h { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .kp-cockpit .kp-hero-agents { grid-column: span 2; }
  .kp-cockpit .kp-agents-layout { flex-wrap: wrap; align-items: flex-start; }
}
@media (prefers-reduced-motion: reduce) {
  .kp-cockpit .kp-live-dot { animation: none; }
}
`;

    const COCKPIT_ACTIONS = [
      { key: "claim", label: "Claim" },
      { key: "review", label: "Review" },
      { key: "done", label: "Done" },
      { key: "move", label: "Other moves" },
    ];

    // One hue per action and per scheme. The dark set belongs to the midnight
    // surface; the light set is deliberately deeper so dots and legend swatches
    // clear 3:1 on white and on the light panel's #f3f6fb base.
    const SCATTER_COLORS = {
      light: {
        claim: "#0369a1",
        review: "#6d28d9",
        done: "#047857",
        move: "#b45309",
        runtime: "#be185d",
      },
      dark: {
        claim: "#7dd3fc",
        review: "#c4b5fd",
        done: "#34d399",
        move: "#fbbf24",
        runtime: "#f472b6",
      },
    };

    /** Inject the cockpit stylesheet once; a no-op without a DOM. */
    function useCockpitStyle() {
      useEffect(() => {
        try {
          if (
            typeof document === "undefined" ||
            typeof document.createElement !== "function" ||
            !document.head
          ) {
            return undefined;
          }
          const existing =
            (typeof document.getElementById === "function"
              ? document.getElementById(COCKPIT_STYLE_ID)
              : null) ??
            (typeof document.head.querySelector === "function"
              ? document.head.querySelector(`#${COCKPIT_STYLE_ID}`)
              : null);
          if (existing) {
            // A hot-reloaded module replaces the rules instead of stacking them.
            if (existing.textContent !== COCKPIT_CSS) {
              existing.textContent = COCKPIT_CSS;
            }
            return undefined;
          }
          const style = document.createElement("style");
          style.id = COCKPIT_STYLE_ID;
          style.textContent = COCKPIT_CSS;
          document.head.appendChild(style);
        } catch {
          // No document (tests, SSR): the layout still renders, just unstyled.
        }
        return undefined;
      }, []);
    }

    function signed(value) {
      return value > 0 ? `+${value}` : String(value);
    }

    function countLabel(count, one, many = `${one}s`) {
      return `${count} ${count === 1 ? one : many}`;
    }

    /** Local `HH:mm` or `MM/DD HH:mm:ss` in `timeZone`. */
    function cockpitClock(timeZone, date, withSeconds) {
      const pad = (value) => String(value).padStart(2, "0");
      try {
        const parts = new Intl.DateTimeFormat("en-GB", {
          timeZone,
          hourCycle: "h23",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        }).formatToParts(date);
        const pick = (type) =>
          parts.find((part) => part.type === type)?.value ?? "";
        return withSeconds
          ? `${pick("month")}/${pick("day")} ${pick("hour")}:${pick("minute")}:${pick("second")}`
          : `${pick("hour")}:${pick("minute")}`;
      } catch {
        return withSeconds
          ? `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
          : `${pad(date.getHours())}:${pad(date.getMinutes())}`;
      }
    }

    // StepFun's official circular matrix mark (same path as the Web cockpit).
    const STEPFUN_PATH =
      "M12 0C5.372 0 0 5.372 0 12s5.372 12 12 12 12-5.372 12-12S18.628 0 12 0zM8.762 19.614H4.376v-4.386h4.386v4.386zm5.423 0H9.798v-4.386h4.387v4.386zm0-5.42H9.798V9.81h4.387v4.386zm0-5.418H9.798V4.39h4.387v4.386zm5.422-.004h-4.386V4.386h4.386v4.386z";

    /** The exact brand marks the Web cockpit draws next to each model. */
    function modelLogo(family) {
      const common = {
        width: 15,
        height: 15,
        viewBox: "0 0 24 24",
        "aria-hidden": "true",
        focusable: "false",
      };
      if (family === "gemini") {
        return h(
          "svg",
          { ...common, fill: "none" },
          h(
            "defs",
            null,
            h(
              "linearGradient",
              { id: "kp-dsh-gm", x1: "0", y1: "0", x2: "24", y2: "24" },
              h("stop", { offset: "0%", stopColor: "#60a5fa" }),
              h("stop", { offset: "50%", stopColor: "#a78bfa" }),
              h("stop", { offset: "100%", stopColor: "#f472b6" }),
            ),
          ),
          h("path", {
            d: "M12 2C12 8.2 15.8 12 22 12C15.8 12 12 15.8 12 22C12 15.8 8.2 12 2 12C8.2 12 12 8.2 12 2Z",
            fill: "url(#kp-dsh-gm)",
          }),
        );
      }
      if (family === "deepseek") {
        return h(
          "svg",
          { ...common, fill: "none" },
          h("path", {
            d: "M19.8 9.2c-.8-.3-1.8-.1-2.5.4-.7-2.6-3-4.6-6-4.6-3.7 0-6.5 2.9-6.5 6.6 0 3.7 2.8 6.4 6.9 6.4 3.4 0 6.2-1.9 7.3-4.7.9-.3 1.8-1 2.2-2 .3-.8-.5-1.7-1.4-2.1Z",
            fill: "#4d6bfe",
          }),
          h("circle", { cx: 10.2, cy: 10.6, r: 1.35, fill: "#fff" }),
          h("path", {
            d: "M6.2 13.8c1.3 1.4 3.3 2 5.4 1.6",
            stroke: "#93c5fd",
            strokeWidth: 1.4,
            strokeLinecap: "round",
          }),
        );
      }
      if (family === "gpt") {
        return h(
          "svg",
          {
            ...common,
            fill: "none",
            stroke: "#e2e8f0",
            strokeWidth: 1.65,
            strokeLinecap: "round",
            strokeLinejoin: "round",
          },
          h("circle", { cx: 12, cy: 12, r: 3.2 }),
          h("path", {
            d: "M12 3.2v5.2M19.6 7.6l-4.5 2.6M19.6 16.4l-4.5-2.6M12 20.8v-5.2M4.4 16.4l4.5-2.6M4.4 7.6l4.5 2.6",
          }),
          h("circle", {
            cx: 12,
            cy: 12,
            r: 8.6,
            strokeDasharray: "6 4",
            opacity: 0.65,
          }),
        );
      }
      if (family === "claude") {
        return h(
          "svg",
          {
            ...common,
            fill: "none",
            stroke: "#fb923c",
            strokeWidth: 1.9,
            strokeLinecap: "round",
          },
          h("path", {
            d: "M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4",
          }),
        );
      }
      if (family === "step") {
        return h(
          "svg",
          { ...common, fill: "#00A9FF", fillRule: "evenodd" },
          h("path", { d: STEPFUN_PATH }),
        );
      }
      return h(
        "svg",
        {
          ...common,
          fill: "none",
          stroke: "#94a3b8",
          strokeWidth: 1.8,
          strokeLinecap: "round",
        },
        h("circle", { cx: 12, cy: 12, r: 8 }),
        h("circle", { cx: 12, cy: 12, r: 2.5, fill: "#94a3b8" }),
      );
    }

    /**
     * The DSH sidebar cockpit: two rows of tiles and the single-axis state
     * transition starfield, matching the Web Insights v3 cockpit.
     *
     * Deliberately a plain function, not a component: BoardPanel owns the
     * interaction state (legend toggles, hover tooltip) and calls this during
     * its own render, so the hook order stays BoardPanel's.
     */
    function cockpitRangeControls({
      pulse,
      draft,
      error,
      onFrom,
      onTo,
      onApply,
      onReset,
    }) {
      const from = draft?.from ?? localInputValue(pulse?.from);
      const to = draft?.to ?? localInputValue(pulse?.to);
      return h(
        "form",
        {
          className: "kp-range",
          "data-action": "pulse-range",
          onSubmit: (event) => {
            event.preventDefault?.();
            onApply();
          },
        },
        h(
          "label",
          null,
          h("span", null, "From"),
          h("input", {
            type: "datetime-local",
            value: from,
            step: 60,
            required: true,
            "aria-label": "Pulse range start",
            onChange: (event) => onFrom(event.target.value),
          }),
        ),
        h(
          "label",
          null,
          h("span", null, "To"),
          h("input", {
            type: "datetime-local",
            value: to,
            step: 60,
            required: true,
            max: localInputValue(new Date().toISOString()),
            "aria-label": "Pulse range end",
            onChange: (event) => onTo(event.target.value),
          }),
        ),
        h(
          "button",
          {
            type: "button",
            className: "kp-range-apply",
            "data-action": "apply-pulse-range",
            onClick: onApply,
          },
          "Apply",
        ),
        h(
          "button",
          {
            type: "button",
            className: "kp-range-reset",
            "data-action": "reset-pulse-range",
            onClick: onReset,
          },
          "Reset 24h",
        ),
        error
          ? h("span", { className: "kp-range-error", role: "alert" }, error)
          : null,
      );
    }

    /** A zero-value stand-in used only while no history for the range exists. */
    const EMPTY_COCKPIT_PULSE = {
      done: 0,
      created: 0,
      net: 0,
      activeCards: 0,
      transitions: 0,
      previous: { done: 0, created: 0 },
      actors: { humans: 0, agents: 0 },
      transitionsList: [],
    };

    /** Runtime snapshots are trusted for the same 60s as the telemetry reader. */
    const LIVE_STALE_AFTER_MS = 60_000;
    const LIVE_TONE_COLORS = {
      runtime: "#34d399",
      board: "#94a3b8",
      stale: "#fbbf24",
      pending: "#38bdf8",
      empty: "#64748b",
    };

    function liveModelsOfCockpit(live) {
      if (Array.isArray(live?.models)) return live.models;
      if (Array.isArray(live?.activeModels)) return live.activeModels;
      return [];
    }

    function cockpitTimestamp(value) {
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (typeof value === "string" && value !== "") {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
      }
      return null;
    }

    /** Harness ids behind runtime telemetry; generic `runtime` is not a vendor. */
    function cockpitHarnessSources(live) {
      const raw = live?.sources ?? live?.harnesses;
      const sources = [];
      if (Array.isArray(raw)) {
        for (const item of raw) {
          const name =
            typeof item === "string"
              ? item
              : (item?.source ?? item?.harness ?? item?.name ?? item?.id);
          if (typeof name === "string" && name.trim() !== "") {
            sources.push(name.trim());
          }
        }
      } else if (raw && typeof raw === "object") {
        for (const key of Object.keys(raw)) {
          if (key.trim() !== "") sources.push(key.trim());
        }
      }
      if (sources.length === 0 && typeof live?.source === "string") {
        const source = live.source.trim();
        if (source !== "" && source !== "runtime" && source !== "board") {
          sources.push(source);
        }
      }
      return [...new Set(sources)];
    }

    function cockpitClockTime(timestamp) {
      const date = new Date(timestamp);
      if (!Number.isFinite(date.getTime())) return "";
      const pad = (value) => String(value).padStart(2, "0");
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }

    /**
     * What the live row may say. Retained data after a failed refresh, an
     * expired runtime snapshot and an empty row are distinct from live data.
     */
    /** Same contract as Web's runtimeSeriesSegments: keep runs, drop junk. */
    function cockpitRuntimeSegments(series) {
      if (!series || !Array.isArray(series.segments)) return [];
      return series.segments
        .map((segment) => {
          if (!Array.isArray(segment)) return [];
          return segment
            .filter(
              (point) =>
                point !== null &&
                typeof point === "object" &&
                Number.isFinite(Date.parse(point.ts)) &&
                Number.isFinite(point.running) &&
                point.running >= 0,
            )
            .map((point) => ({ ts: point.ts, running: point.running }));
        })
        .filter((segment) => segment.length > 0);
    }

    function cockpitLiveView({ live, frame, receivedAt, loading, error }) {
      const hasLive = live !== null && typeof live === "object";
      const runtimeSource =
        hasLive && (live.source === "runtime" || live.source === "dsh");
      const models = hasLive ? liveModelsOfCockpit(live) : [];
      const activeAgents = hasLive ? Number(live.activeAgents) || 0 : 0;
      // A fresh runtime snapshot with zero active agents is still runtime
      // telemetry (all idle, or an explicit zero report), never "No data".
      const empty =
        !hasLive ||
        (!runtimeSource && activeAgents === 0 && models.length === 0);
      const marker = String(
        live?.freshness ?? live?.status ?? "",
      ).toLowerCase();
      const markedStale =
        marker === "stale" ||
        marker === "expired" ||
        marker === "outdated" ||
        live?.fresh === false ||
        live?.stale === true;
      // Age follows the earliest writer expiry when the server reports one:
      // the newest `updatedAt` must not extend a slower writer's snapshot.
      // Without `expiresAt`, fall back to `updatedAt + ttlMs`; `receivedAt` is
      // only for an older server that sends neither timestamp.
      const snapshotUpdatedAt = cockpitTimestamp(live?.updatedAt);
      const receivedTime = cockpitTimestamp(receivedAt);
      const lastUpdated = runtimeSource
        ? (snapshotUpdatedAt ?? receivedTime)
        : (receivedTime ?? cockpitTimestamp(frame?.generatedAt));
      const ttlMs =
        runtimeSource &&
        typeof live?.ttlMs === "number" &&
        Number.isFinite(live.ttlMs) &&
        live.ttlMs > 0
          ? live.ttlMs
          : LIVE_STALE_AFTER_MS;
      const ageBase = runtimeSource
        ? (snapshotUpdatedAt ?? receivedTime)
        : null;
      const explicitExpiry = runtimeSource
        ? cockpitTimestamp(live?.expiresAt)
        : null;
      const expiresAt =
        explicitExpiry ?? (ageBase === null ? null : ageBase + ttlMs);
      const ageStale = expiresAt !== null && Date.now() > expiresAt;
      const staleReason = error
        ? "error"
        : markedStale
          ? "freshness"
          : ageStale
            ? "age"
            : null;
      const stale = hasLive && staleReason !== null;

      let state = "board";
      if (stale) state = "stale";
      else if (loading) state = "refreshing";
      else if (empty) state = "empty";
      else if (runtimeSource) state = "runtime";

      const tone =
        state === "runtime"
          ? "runtime"
          : state === "board"
            ? "board"
            : state === "stale"
              ? "stale"
              : state === "empty"
                ? "empty"
                : "pending";
      const badge =
        state === "runtime"
          ? "Runtime live"
          : state === "board"
            ? "Board estimated"
            : state === "stale"
              ? "Stale"
              : state === "refreshing"
                ? hasLive
                  ? "Refreshing…"
                  : "Loading…"
                : "No data";
      const title = !hasLive
        ? "Agent activity"
        : runtimeSource
          ? "Active Agents · Runtime"
          : "Doing owners (estimated)";

      let note = "Inferred from Doing cards and the latest recorded card event";
      if (state === "stale") {
        note =
          staleReason === "error"
            ? `Last successful update; refresh failed: ${error}. Data may be out of date.`
            : "Snapshot no longer fresh; data may be out of date.";
      } else if (state === "refreshing") {
        note = hasLive ? "Refreshing data…" : "Loading live status…";
      } else if (state === "empty") {
        if (error && !hasLive) note = `Could not load live status: ${error}`;
        else if (!hasLive) note = "No live telemetry or Doing cards yet.";
        else if (runtimeSource) {
          note = "Runtime snapshot reports no active agents.";
        } else {
          note = "No runtime snapshot and no Doing cards to estimate.";
        }
      } else if (runtimeSource) {
        note = `${Number(live.mainAgents) || 0} main · ${Number(live.subagents) || 0} sub-agent · ${Number(live.orchestratingAgents) || 0} orchestrating · ${Number(live.idleAgents) || 0} idle`;
      }

      const sources = runtimeSource ? cockpitHarnessSources(live) : [];
      const sourcesLabel =
        sources.length === 0
          ? ""
          : sources.length === 1
            ? `Harness source: ${sources[0]}`
            : `Harness sources: ${sources.join(", ")}`;
      const rowTag =
        state === "runtime"
          ? "LIVE STATUS · NOW"
          : state === "board"
            ? "BOARD ESTIMATE · NOW"
            : state === "stale"
              ? "STALE · LAST KNOWN"
              : state === "refreshing"
                ? hasLive
                  ? "REFRESHING · NOW"
                  : "LOADING · NOW"
                : "NO DATA · NOW";
      return {
        state,
        tone,
        runtime: runtimeSource,
        hasLive,
        empty,
        stale,
        staleReason,
        title,
        badge,
        note,
        modelsLabel: runtimeSource ? "" : "Inferred from events / owners",
        sourcesLabel,
        updatedKind:
          lastUpdated === null
            ? null
            : runtimeSource && snapshotUpdatedAt !== null
              ? "snapshot"
              : "fetched",
        updatedLabel:
          lastUpdated === null
            ? ""
            : `${runtimeSource && snapshotUpdatedAt !== null ? "Updated" : "Fetched"} ${cockpitClockTime(lastUpdated)}`,
        rowTag,
      };
    }

    function renderCockpit({
      data,
      live: liveInput,
      pulse: pulseInput,
      runtimeSeries = null,
      historyLoading = false,
      historyUnavailable = false,
      historyError = null,
      refreshing = false,
      receivedAt = null,
      hiddenActions,
      setHiddenActions,
      tip,
      setTip,
      keepScatterTipOpen,
      closeScatterTipSoon,
      closeScatterTip,
      scatterTipUi,
      rangeControls,
      collapsed = false,
      setCollapsed,
      onOpenCard,
      dark = false,
    }) {
      // Live status and historical numbers share a payload but not a lifetime:
      // a range switch keeps the live snapshot while the new history loads,
      // and a failure keeps the header and range controls so Reset 24h stays
      // reachable.
      const rawPulse = pulseInput ?? data?.last24h ?? null;
      const hasPulse = rawPulse !== null && typeof rawPulse === "object";
      const scatterColors = SCATTER_COLORS[dark ? "dark" : "light"];
      const pulse = hasPulse ? rawPulse : EMPTY_COCKPIT_PULSE;
      const liveData = liveInput ?? data?.live ?? null;
      const live =
        liveData !== null && typeof liveData === "object"
          ? liveData
          : {
              doing: 0,
              review: 0,
              todo: 0,
              activeAgents: 0,
              source: "board",
              models: [],
            };
      const hidden = hiddenActions instanceof Set ? hiddenActions : new Set();
      const runtimeSegs = cockpitRuntimeSegments(runtimeSeries);
      const hasRuntime = runtimeSegs.length > 0;
      const liveView = cockpitLiveView({
        live: liveData,
        frame: data,
        receivedAt,
        loading: refreshing || historyLoading,
        error: historyError,
      });
      const models = liveModelsOfCockpit(liveData);
      const transitions = Array.isArray(pulse.transitionsList)
        ? pulse.transitionsList
        : [];
      const previous =
        pulse.previous && typeof pulse.previous === "object"
          ? pulse.previous
          : { done: 0, created: 0 };
      const actors =
        pulse.actors && typeof pulse.actors === "object"
          ? pulse.actors
          : { humans: 0, agents: 0 };
      const done = Number(pulse.done) || 0;
      const created = Number(pulse.created) || 0;
      const net = Number(pulse.net) || 0;
      const activeCards = Number(pulse.activeCards) || 0;
      const transitionCount = Number.isFinite(Number(pulse.transitions))
        ? Number(pulse.transitions)
        : transitions.length;
      const prevDone = Number(previous.done) || 0;
      const humans = Number(actors.humans) || 0;
      const agents = Number(actors.agents) || 0;
      const timeZone = localTimeZone();

      const toggleAction = (key) => {
        closeScatterTip();
        setHiddenActions((current) => {
          const next = new Set(current instanceof Set ? current : []);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
      };

      const stat = (key, label, value, note, options = {}) =>
        h(
          "div",
          { key, className: `kp-stat ${options.className ?? ""}`.trim() },
          h(
            "div",
            { className: "kp-stat-top" },
            h("span", { className: "kp-stat-label" }, label),
            options.badge
              ? h(
                  "span",
                  {
                    className: `kp-pill ${options.badgeClass ?? ""}`.trim(),
                  },
                  options.badge,
                )
              : null,
          ),
          h(
            "strong",
            {
              className: `kp-stat-value ${options.valueClass ?? ""}`.trim(),
            },
            String(value),
          ),
          h("span", { className: "kp-stat-note" }, note),
        );

      const livePillClass =
        liveView.tone === "runtime"
          ? "kp-pill-emerald"
          : `kp-pill-${liveView.tone}`;

      const agentCard = h(
        "div",
        { className: "kp-stat kp-hero-agents" },
        h(
          "div",
          { className: "kp-stat-top" },
          h("span", { className: "kp-stat-label" }, liveView.title),
          h("span", { className: `kp-pill ${livePillClass}` }, liveView.badge),
        ),
        h(
          "div",
          { className: "kp-agents-layout" },
          h(
            "div",
            { className: "kp-agents-summary" },
            h(
              "strong",
              { className: "kp-stat-value" },
              String(Number(live.activeAgents) || 0),
            ),
            h("span", { className: "kp-stat-note" }, liveView.note),
          ),
          models.length > 0 || liveView.modelsLabel
            ? h(
                "div",
                { className: "kp-model-area" },
                liveView.modelsLabel
                  ? h(
                      "span",
                      { className: "kp-model-source" },
                      liveView.modelsLabel,
                    )
                  : null,
                models.length > 0
                  ? h(
                      "div",
                      { className: "kp-model-pills" },
                      ...models.map((model) => {
                        const family = model.family ?? "other";
                        const label =
                          family === "other"
                            ? "Other"
                            : (model.label ?? family);
                        const count = Number(model.agents) || 0;
                        return h(
                          "span",
                          {
                            key: family,
                            className: "kp-model-pill",
                            title: `${label} ${count}`,
                            "aria-label": `${label} ${count}`,
                          },
                          h("span", { className: "kp-model-dot" }),
                          h(
                            "span",
                            { className: "kp-model-icon" },
                            modelLogo(family),
                          ),
                          h("span", { className: "kp-model-name" }, label),
                          h(
                            "strong",
                            { className: "kp-model-count" },
                            String(count),
                          ),
                        );
                      }),
                    )
                  : h(
                      "span",
                      { className: "kp-model-source-empty" },
                      "No model families inferred yet",
                    ),
              )
            : null,
        ),
      );

      const liveRow = h(
        "div",
        { className: "kp-row-block" },
        h(
          "div",
          { className: "kp-row-tag" },
          h("i", {
            style: {
              background: LIVE_TONE_COLORS[liveView.tone] ?? "#94a3b8",
            },
          }),
          liveView.rowTag,
        ),
        h(
          "div",
          { className: "kp-row-live" },
          agentCard,
          stat("doing", "In Progress", live.doing, "Cards currently claimed", {
            badge: "DOING",
            badgeClass: "kp-pill-sky",
            valueClass: "kp-sky",
          }),
          stat(
            "review",
            "Awaiting Review",
            live.review,
            "Waiting at the review gate",
            {
              badge: "REVIEW",
              badgeClass: "kp-pill-violet",
              valueClass: "kp-violet",
            },
          ),
          stat("todo", "Ready Queue", live.todo, "Todo cards ready to claim"),
        ),
      );

      // With no answer for this scope yet, the first row states that it is
      // loading or unavailable instead of inventing zero counts.
      const liveRowView =
        liveData === null
          ? h(
              "div",
              {
                className: "kp-row-block kp-live-unavailable",
                "data-live-state": liveView.state,
              },
              h(
                "div",
                { className: "kp-row-tag" },
                h("i", {
                  style: {
                    background: LIVE_TONE_COLORS[liveView.tone] ?? "#94a3b8",
                  },
                }),
                liveView.rowTag,
              ),
              h(
                "div",
                { className: "kp-stat kp-hero-agents" },
                h(
                  "div",
                  { className: "kp-stat-top" },
                  h("span", { className: "kp-stat-label" }, liveView.title),
                  h(
                    "span",
                    { className: `kp-pill ${livePillClass}` },
                    liveView.badge,
                  ),
                ),
                h(
                  "p",
                  { className: "kp-history-message", role: "status" },
                  historyLoading
                    ? "Loading live status…"
                    : historyError
                      ? `Could not load live status: ${historyError}`
                      : "No live telemetry for this scope yet.",
                ),
              ),
            )
          : liveRow;

      const doneNote = `Completed ${done} · Created ${created}`;
      const netNote =
        net > 0 ? doneNote : net === 0 ? "Balanced" : `+${Math.abs(net)} scope`;
      const actorNote = `${countLabel(humans, "human", "humans")} · ${countLabel(agents, "agent")}`;
      const row24 = h(
        "div",
        { className: "kp-row-block" },
        h(
          "div",
          { className: "kp-row-tag" },
          h("i", { style: { background: "#38bdf8" } }),
          "Task Events",
        ),
        h(
          "div",
          { className: "kp-row-24h" },
          stat("done", "Completed", done, doneNote, {
            className: "kp-hero-done",
            badge:
              prevDone === 0 && done > 0
                ? "Fresh sprint"
                : `${signed(done - prevDone)} vs previous period`,
            badgeClass: "kp-pill-emerald",
            valueClass: "kp-emerald",
          }),
          stat(
            "net",
            "Net Cleared",
            net > 0 ? `+${net}` : String(net),
            netNote,
            { valueClass: net > 0 ? "kp-emerald" : "" },
          ),
          stat(
            "momentum",
            "Momentum",
            activeCards,
            `${activeCards} cards · ${transitionCount} transitions`,
          ),
          stat("actors", "Contributors", humans + agents, actorNote),
        ),
      );

      const counts = { claim: 0, review: 0, done: 0, move: 0 };
      for (const item of transitions) {
        const key = Object.prototype.hasOwnProperty.call(counts, item.action)
          ? item.action
          : "move";
        counts[key] += 1;
      }

      const legend = h(
        "div",
        { className: "kp-scatter-legend" },
        h("span", { className: "kp-scatter-title" }, "Agent & Task Trace"),
        ...COCKPIT_ACTIONS.map((spec) => {
          const off = hidden.has(spec.key);
          return h(
            "button",
            {
              key: spec.key,
              type: "button",
              className: `kp-scatter-pill${off ? " kp-off" : ""}`,
              "data-action": spec.key,
              "aria-pressed": off ? "false" : "true",
              onClick: () => toggleAction(spec.key),
            },
            h("i", { style: { background: scatterColors[spec.key] } }),
            spec.label,
            h(
              "span",
              { className: "kp-scatter-pill-cnt" },
              String(counts[spec.key]),
            ),
          );
        }),
        ...(hasRuntime
          ? [
              h(
                "button",
                {
                  key: "runtime",
                  type: "button",
                  className: `kp-scatter-pill${hidden.has("runtime") ? " kp-off" : ""}`,
                  "data-action": "runtime",
                  "aria-pressed": hidden.has("runtime") ? "false" : "true",
                  title:
                    "Sampled from runtime snapshots every 30s; a gap means no telemetry, not zero",
                  onClick: () => toggleAction("runtime"),
                },
                h("i", {
                  style: {
                    background: scatterColors.runtime,
                    width: 14,
                    height: 2,
                    borderRadius: 2,
                  },
                }),
                "Running agents",
              ),
            ]
          : []),
      );

      const scatterEmpty = h(
        "p",
        { className: "kp-scatter-empty" },
        "No state transitions recorded in the selected period.",
      );

      let scatterBody = scatterEmpty;
      const startMs = Date.parse(pulse.from);
      const endMs = Date.parse(pulse.to);
      const endShowsNow =
        Number.isFinite(endMs) && endMs >= Date.now() - 60_000;
      if (
        (transitions.length > 0 || hasRuntime) &&
        Number.isFinite(startMs) &&
        Number.isFinite(endMs) &&
        endMs > startMs
      ) {
        // Geometry follows the Web chart; the viewBox is 1000 wide so it draws
        // at nearly 1:1 in a 900–1000px sidebar like the 1220px Web panel did.
        const W = 1000;
        const H = 236;
        const L = 24;
        const R = 34;
        const T = 20;
        const B = 36;
        const midY = (T + (H - B)) / 2;
        const minY = T + 12;
        const maxY = H - B - 12;
        const xOf = (timestamp) => {
          const ratio = Math.max(
            0,
            Math.min(1, (Date.parse(timestamp) - startMs) / (endMs - startMs)),
          );
          return L + ratio * (W - L - R);
        };

        // Beeswarm placement on the single time axis, same thresholds as Web.
        const placed = [];
        const MIN_DIST = 11.5;
        for (const item of transitions) {
          const cx = xOf(item.ts);
          const idNumber = Number(item.id) || 0;
          const seed = ((idNumber * 9301 + 49297) % 233280) / 233280;
          const sign = idNumber % 2 === 0 ? 1 : -1;
          let bestY = midY + (seed - 0.5) * 24;
          const candidates = [bestY];
          for (let step = 1; step <= 24; step += 1) {
            const off = step * 5.2;
            candidates.push(midY + sign * off, midY - sign * off);
          }
          for (const cy of candidates) {
            if (cy < minY || cy > maxY) continue;
            let hit = false;
            for (let i = placed.length - 1; i >= 0; i -= 1) {
              const prev = placed[i];
              if (cx - prev.cx > MIN_DIST + 2) break;
              const dx = cx - prev.cx;
              const dy = cy - prev.cy;
              if (dx * dx + dy * dy < MIN_DIST * MIN_DIST) {
                hit = true;
                break;
              }
            }
            if (!hit) {
              bestY = cy;
              break;
            }
          }
          placed.push({
            item,
            cx,
            cy: Math.max(minY, Math.min(maxY, bestY)),
          });
        }

        /**
         * Position the glass card beside a dot in viewport coordinates. Fixed
         * positioning keeps the card out of `kp-board-scroll`'s overflow clip:
         * dots near the top edge flip it below, dots near the bottom keep it
         * above, and it clamps horizontally to the visible scroll area.
         */
        const showTip = (event, entry) => {
          keepScatterTipOpen();
          const TIP_WIDTH = 300;
          const TIP_GAP = 10;
          const TIP_EDGE = 8;
          const target = event?.currentTarget;
          let bounds = null;
          let dotRect = null;
          let viewportHeight = null;
          try {
            if (
              typeof window !== "undefined" &&
              Number.isFinite(window.innerHeight) &&
              window.innerHeight > 0
            ) {
              viewportHeight = window.innerHeight;
            }
            dotRect = target?.getBoundingClientRect?.() ?? null;
            const scroller =
              target?.closest?.(".kp-board-scroll") ??
              target?.ownerSVGElement?.closest?.(".kp-board-scroll") ??
              null;
            const visible = scroller?.getBoundingClientRect?.() ?? null;
            if (visible && visible.width > 0 && visible.height > 0) {
              bounds = {
                left: visible.left,
                top: visible.top,
                right: visible.left + visible.width,
                bottom: visible.top + visible.height,
              };
            } else if (
              typeof window !== "undefined" &&
              window.innerWidth > 0 &&
              window.innerHeight > 0
            ) {
              bounds = {
                left: 0,
                top: 0,
                right: window.innerWidth,
                bottom: window.innerHeight,
              };
            }
          } catch {
            // Keep the fallback geometry when the host has no layout to measure.
          }
          if (bounds === null) {
            bounds = { left: 0, top: 0, right: 1000, bottom: (1000 * H) / W };
          }
          let dotX;
          let dotTop;
          let dotBottom;
          if (
            dotRect &&
            Number.isFinite(dotRect.left) &&
            Number.isFinite(dotRect.top)
          ) {
            dotX = dotRect.left + (dotRect.width || 0) / 2;
            dotTop = dotRect.top;
            dotBottom = Number.isFinite(dotRect.bottom)
              ? dotRect.bottom
              : dotRect.top + (dotRect.height || 0);
          } else {
            dotX = (entry.cx / W) * 1000;
            dotTop = (entry.cy / W) * 1000;
            dotBottom = dotTop;
          }
          const width = Math.max(
            80,
            Math.min(TIP_WIDTH, bounds.right - bounds.left - TIP_EDGE * 2),
          );
          const left = Math.max(
            bounds.left + TIP_EDGE,
            Math.min(bounds.right - TIP_EDGE - width, dotX - width / 2),
          );
          // The card has no fixed height: its title may wrap to any number of
          // lines. Measure the room on both sides of the dot, pick the roomier
          // one, and cap the card at exactly that room. When it sits above the
          // dot we anchor by `bottom`, so the card grows upward instead of
          // pushing its lower edge past the visible area.
          const roomAbove = Math.max(
            0,
            dotTop - TIP_GAP - (bounds.top + TIP_EDGE),
          );
          const roomBelow = Math.max(
            0,
            bounds.bottom - TIP_EDGE - (dotBottom + TIP_GAP),
          );
          const placeAbove = roomAbove >= roomBelow;
          const maxHeight = Math.max(
            0,
            Math.floor(placeAbove ? roomAbove : roomBelow),
          );
          const placement = placeAbove
            ? {
                bottom: (viewportHeight ?? bounds.bottom) - (dotTop - TIP_GAP),
              }
            : { top: dotBottom + TIP_GAP };
          setTip({
            item: entry.item,
            left: Math.round(left),
            width: Math.round(width),
            maxHeight,
            ...placement,
          });
        };

        const svgChildren = [];
        svgChildren.push(
          h(
            "defs",
            { key: "defs" },
            h(
              "linearGradient",
              {
                id: "kp-dsh-dens",
                x1: "0",
                y1: "0",
                x2: "0",
                y2: "1",
              },
              h("stop", {
                offset: "0%",
                stopColor: scatterColors.claim,
                stopOpacity: 0.22,
              }),
              h("stop", {
                offset: "100%",
                stopColor: scatterColors.claim,
                stopOpacity: 0.01,
              }),
            ),
          ),
        );

        [0, 0.25, 0.5, 0.75, 1].forEach((fraction, index) => {
          const gx = L + fraction * (W - L - R);
          svgChildren.push(
            h("line", {
              key: `grid-${index}`,
              x1: gx.toFixed(1),
              x2: gx.toFixed(1),
              y1: String(T),
              y2: String(H - B),
              className: index === 4 ? "kp-scatter-now" : "kp-scatter-grid",
            }),
            h(
              "text",
              {
                key: `tick-${index}`,
                x: gx.toFixed(1),
                y: String(H - 10),
                textAnchor:
                  index === 0 ? "start" : index === 4 ? "end" : "middle",
                className: "kp-scatter-tick",
              },
              index === 4
                ? endShowsNow
                  ? "Now"
                  : cockpitClock(timeZone, new Date(endMs), false)
                : cockpitClock(
                    timeZone,
                    new Date(startMs + fraction * (endMs - startMs)),
                    false,
                  ),
            ),
          );
        });

        svgChildren.push(
          h("line", {
            key: "axis",
            x1: String(L),
            x2: String(W - R),
            y1: midY.toFixed(1),
            y2: midY.toFixed(1),
            className: "kp-scatter-axis",
          }),
        );

        // Subtle baseline density wave behind the dots.
        const bins = 48;
        const binCounts = new Array(bins).fill(0);
        for (const entry of placed) {
          const bi = Math.min(
            bins - 1,
            Math.max(0, Math.floor(((entry.cx - L) / (W - L - R)) * bins)),
          );
          binCounts[bi] += 1;
        }
        const maxBin = Math.max(1, ...binCounts);
        const areaPts = binCounts.map((count, index) => {
          const bx = L + ((index + 0.5) / bins) * (W - L - R);
          const by = H - B - (count / maxBin) * 32;
          return `${bx.toFixed(1)},${by.toFixed(1)}`;
        });
        svgChildren.push(
          h("path", {
            key: "density",
            d: `M ${L},${H - B} L ${areaPts.join(" L ")} L ${W - R},${H - B} Z`,
            fill: "url(#kp-dsh-dens)",
          }),
        );

        if (hasRuntime) {
          const runtimeColor = scatterColors.runtime;
          const runtimePoints = runtimeSegs.flat();
          const peakRuntime =
            runtimePoints.length === 0
              ? 0
              : Math.max(...runtimePoints.map((point) => point.running));
          const runtimeScaleMax = Math.max(1, peakRuntime);
          const runtimeTop = T + 10;
          const runtimeBottom = H - B - 10;
          const runtimeY = (value) =>
            runtimeBottom -
            (value / runtimeScaleMax) * (runtimeBottom - runtimeTop);
          const runtimeChildren = [
            h(
              "title",
              { key: "runtime-title" },
              `Running agents · peak ${peakRuntime}`,
            ),
          ];
          runtimeSegs.forEach((segment, segmentIndex) => {
            if (segment.length === 1) {
              runtimeChildren.push(
                h("circle", {
                  key: `runtime-dot-${segmentIndex}`,
                  cx: xOf(segment[0].ts).toFixed(1),
                  cy: runtimeY(segment[0].running).toFixed(1),
                  r: 2,
                  fill: runtimeColor,
                  opacity: 0.92,
                  className: "kp-scatter-runtime-dot",
                }),
              );
              return;
            }
            runtimeChildren.push(
              h("path", {
                key: `runtime-line-${segmentIndex}`,
                d: segment
                  .map(
                    (point, index) =>
                      `${index === 0 ? "M" : "L"} ${xOf(point.ts).toFixed(1)},${runtimeY(
                        point.running,
                      ).toFixed(1)}`,
                  )
                  .join(" "),
                className: "kp-scatter-runtime-line",
                fill: "none",
                stroke: runtimeColor,
                strokeWidth: 1.7,
                strokeLinejoin: "round",
                strokeLinecap: "round",
                opacity: 0.92,
              }),
            );
          });
          for (const [value, y] of [
            [runtimeScaleMax, runtimeTop],
            [0, runtimeBottom],
          ]) {
            runtimeChildren.push(
              h(
                "text",
                {
                  key: `runtime-tick-${value}`,
                  x: String(W - R + 7),
                  y: (y + 3.5).toFixed(1),
                  textAnchor: "start",
                  className: "kp-scatter-runtime-tick",
                  fill: runtimeColor,
                },
                String(value),
              ),
            );
          }
          svgChildren.push(
            h(
              "g",
              {
                key: "runtime-series",
                className: "kp-scatter-runtime",
                style: hidden.has("runtime") ? { display: "none" } : undefined,
              },
              ...runtimeChildren,
            ),
          );
        }

        const colorByAction = Object.fromEntries(
          COCKPIT_ACTIONS.map((action) => [
            action.key,
            scatterColors[action.key] ?? scatterColors.move,
          ]),
        );
        for (const entry of placed) {
          const item = entry.item;
          const color = colorByAction[item.action] ?? scatterColors.move;
          const hiddenDot = hidden.has(item.action);
          const label = `#${item.cardId} ${item.title}: ${item.from} to ${item.to}`;
          svgChildren.push(
            h(
              "g",
              {
                key: `dot-${item.id}`,
                className: "kp-scatter-dot",
                "data-dot": true,
                "data-dot-action": item.action,
                "data-card-id": item.cardId,
                tabIndex: 0,
                role: "button",
                "aria-label": label,
                "aria-describedby":
                  tip?.item?.id === item.id ? "kp-scatter-tip" : undefined,
                style: hiddenDot ? { display: "none" } : undefined,
                onMouseEnter: (event) => {
                  if (scatterTipUi.tooltipFocused.current) return;
                  scatterTipUi.pointerInside.current = true;
                  showTip(event, entry);
                },
                onMouseLeave: (event) => {
                  scatterTipUi.pointerInside.current = false;
                  closeScatterTipSoon(event);
                },
                onFocus: (event) => {
                  scatterTipUi.focusInside.current = true;
                  scatterTipUi.triggerRef.current =
                    event?.currentTarget ?? null;
                  if (scatterTipUi.skipFocusOpen.current) {
                    scatterTipUi.skipFocusOpen.current = false;
                    keepScatterTipOpen();
                    return;
                  }
                  showTip(event, entry);
                },
                onBlur: (event) => {
                  scatterTipUi.focusInside.current = false;
                  closeScatterTipSoon(event);
                },
                onKeyDown: (event) => {
                  if (event.key === "ArrowDown") {
                    event.preventDefault?.();
                    scatterTipUi.triggerRef.current =
                      event?.currentTarget ?? null;
                    scatterTipUi.focusInside.current = true;
                    scatterTipUi.focusPending.current = true;
                    showTip(event, entry);
                    return;
                  }
                  if (
                    event.key === "Enter" ||
                    event.key === " " ||
                    event.key === "Spacebar"
                  ) {
                    event.preventDefault?.();
                    closeScatterTip();
                    if (typeof onOpenCard === "function") {
                      onOpenCard(item.cardId);
                    }
                  }
                },
                onClick: () => {
                  closeScatterTip();
                  if (typeof onOpenCard === "function") {
                    onOpenCard(item.cardId);
                  }
                },
              },
              h("circle", {
                className: "kp-scatter-halo",
                cx: entry.cx.toFixed(1),
                cy: entry.cy.toFixed(1),
                r: 8.2,
                fill: color,
                opacity: 0.14,
              }),
              h(
                "circle",
                {
                  className: "kp-scatter-core",
                  cx: entry.cx.toFixed(1),
                  cy: entry.cy.toFixed(1),
                  r: 4.4,
                  fill: color,
                },
                h(
                  "title",
                  null,
                  `#${item.cardId} ${item.title} (${item.from} → ${item.to})`,
                ),
              ),
            ),
          );
        }

        const svg = h(
          "svg",
          {
            viewBox: `0 0 ${W} ${H}`,
            className: "kp-pulse-svg",
            role: "img",
            "aria-label": "Agent & Task Trace",
          },
          ...svgChildren,
        );

        let tipView = null;
        if (tip && tip.item) {
          const item = tip.item;
          const actorText = item.model
            ? `@${item.actor} · ${String(item.model).split("/").pop()}`
            : `@${item.actor}`;
          const tipStyle = {
            position: "fixed",
            zIndex: 1000,
            left: tip.left,
            width: tip.width ?? 300,
            maxHeight: tip.maxHeight,
            overflowY: "auto",
            overflowX: "hidden",
          };
          if (Number.isFinite(tip.bottom)) tipStyle.bottom = tip.bottom;
          else tipStyle.top = tip.top;
          tipView = h(
            "div",
            {
              id: "kp-scatter-tip",
              ref: scatterTipUi.tooltipRef,
              className: "kp-scatter-tooltip",
              role: "tooltip",
              tabIndex: 0,
              style: tipStyle,
              onMouseEnter: () => {
                scatterTipUi.pointerInside.current = true;
                keepScatterTipOpen();
              },
              onMouseLeave: (event) => {
                scatterTipUi.pointerInside.current = false;
                closeScatterTipSoon(event);
              },
              onFocus: () => {
                scatterTipUi.tooltipFocused.current = true;
                scatterTipUi.focusInside.current = true;
                keepScatterTipOpen();
              },
              onBlur: (event) => {
                scatterTipUi.tooltipFocused.current = false;
                scatterTipUi.focusInside.current = false;
                closeScatterTipSoon(event);
              },
              onKeyDown: (event) => {
                if (event.key !== "Escape") return;
                event.preventDefault?.();
                event.stopPropagation?.();
                const trigger = scatterTipUi.triggerRef.current;
                closeScatterTip();
                if (trigger && typeof trigger.focus === "function") {
                  scatterTipUi.skipFocusOpen.current = true;
                  trigger.focus();
                }
              },
            },
            h(
              "div",
              { className: "kp-tip-top" },
              h("span", { className: "kp-tip-id" }, `#${item.cardId}`),
              h(
                "span",
                { className: "kp-tip-proj" },
                item.project ?? "No project",
              ),
            ),
            h("div", { className: "kp-tip-title" }, item.title ?? ""),
            h(
              "div",
              { className: "kp-tip-flow" },
              h("span", { className: "kp-tip-state" }, item.from),
              h("span", { className: "kp-tip-arrow" }, "→"),
              h(
                "span",
                { className: `kp-tip-state kp-tip-to-${item.to}` },
                item.to,
              ),
            ),
            h(
              "div",
              { className: "kp-tip-foot" },
              h("span", null, actorText),
              h("span", null, cockpitClock(timeZone, new Date(item.ts), true)),
            ),
          );
        }

        scatterBody = h("div", { className: "kp-scatter-wrap" }, svg, tipView);
      }

      const scatterBox = h(
        "div",
        { className: "kp-scatter-box" },
        h(
          "div",
          { className: "kp-scatter-top" },
          legend,
          h(
            "span",
            { className: "kp-scatter-hint" },
            "Click legend pills to toggle · Hover any dot for card & transition details",
          ),
        ),
        ...(hasRuntime
          ? []
          : [
              h(
                "p",
                { className: "kp-scatter-runtime-empty" },
                "No runtime telemetry in this range",
              ),
            ]),
        scatterBody,
      );

      // With no history for the active range, never show zeroed period tiles:
      // say whether the range is loading or failed, and keep Reset 24h.
      const row24View = hasPulse
        ? row24
        : h(
            "div",
            {
              className: "kp-row-block kp-history-state",
              "data-history-state": historyError
                ? "error"
                : historyLoading
                  ? "loading"
                  : historyUnavailable
                    ? "unavailable"
                    : "empty",
            },
            h(
              "div",
              { className: "kp-row-tag" },
              h("i", { style: { background: "#38bdf8" } }),
              "Task Events",
            ),
            h(
              "p",
              {
                className: "kp-history-message",
                role: historyError ? "alert" : "status",
              },
              historyError
                ? `Could not load the selected period: ${historyError}`
                : historyLoading
                  ? "Loading the selected period…"
                  : historyUnavailable
                    ? "Telemetry unavailable. Historical telemetry is unavailable for this board."
                    : "No history for the selected period yet.",
            ),
          );
      const scatterView = hasPulse ? scatterBox : null;

      return h(
        "div",
        { className: "kp-cockpit", "data-live-state": liveView.state },
        h(
          "section",
          { className: collapsed ? "kp-panel is-collapsed" : "kp-panel" },
          h(
            "button",
            {
              type: "button",
              className: "kp-collapse",
              "data-action": "toggle-cockpit",
              "aria-expanded": !collapsed,
              "aria-label": `${collapsed ? "Expand" : "Collapse"} Tasks Panel`,
              title: `${collapsed ? "Expand" : "Collapse"} Tasks Panel`,
              onClick: () => setCollapsed?.(),
            },
            collapsed ? "▸" : "▾",
          ),
          h(
            "div",
            { className: "kp-head" },
            h(
              "div",
              { className: "kp-title" },
              h("span", {
                className: `kp-live-dot kp-dot-${liveView.tone}`,
              }),
              h("h2", { className: "kp-heading" }, "Tasks Panel"),
            ),
            liveView.sourcesLabel || liveView.updatedLabel
              ? h(
                  "div",
                  { className: "kp-head-meta" },
                  liveView.sourcesLabel
                    ? h(
                        "span",
                        { className: "kp-source-chip" },
                        liveView.sourcesLabel,
                      )
                    : null,
                  liveView.updatedLabel
                    ? h(
                        "span",
                        { className: "kp-updated" },
                        liveView.updatedLabel,
                      )
                    : null,
                )
              : null,
          ),
          ...(collapsed
            ? []
            : [
                liveView.state === "stale"
                  ? h(
                      "p",
                      { className: "kp-live-note", role: "status" },
                      liveView.note,
                    )
                  : null,
                rangeControls,
                liveRowView,
                historyError && hasPulse
                  ? h(
                      "p",
                      { className: "kp-history-error", role: "alert" },
                      `Could not refresh the selected period: ${historyError}`,
                    )
                  : null,
                row24View,
                scatterView,
              ].filter(Boolean)),
        ),
      );
    }

    /* ---------------------------------- panel --------------------------------- */

    function BoardPanel(props = {}) {
      const { status, board, error, at } = useBoard();
      const cwd = useSessionCwd(props);
      const [query, setQuery] = useState("");
      // `undefined` follows this Session's workspace; `null` is the explicit All
      // projects choice, so a manual pick survives the 20s refresh.
      const [projectChoice, setProjectChoice] = useState(undefined);
      const [expandedId, setExpandedId] = useState(null);
      const [details, setDetails] = useState({});
      const [collapsedStates, setCollapsedStates] = useState(() => new Set());
      // Column paging and `Show all` live here rather than inside a column, so
      // the 20s refresh re-renders the same page instead of resetting it.
      const [pages, setPages] = useState({});
      const [expandedStates, setExpandedStates] = useState(() => new Set());
      const [fullBoard, setFullBoard] = useState({ status: "idle" });
      // The synchronous in-flight lock and the blank tab opened at click time
      // are refs, not state: two clicks in one render frame must see the first
      // one immediately, and unmount cleanup must close that exact tab.
      const fullBoardLaunch = useRef({
        opening: false,
        mounted: true,
        tab: null,
      });

      useEffect(() => {
        const launch = fullBoardLaunch.current;
        launch.mounted = true;
        return () => {
          launch.mounted = false;
          closeTab(launch.tab);
          launch.tab = null;
          launch.opening = false;
        };
      }, []);

      const toggleCard = useCallback(
        (id) => {
          const opening = expandedId !== id;
          setExpandedId(opening ? id : null);
          if (!opening) return;
          if (details[id]?.status === "ready") return;
          setDetails((map) => ({ ...map, [id]: { status: "loading" } }));
          void readCardJson(id).then((result) => {
            setDetails((map) => ({
              ...map,
              [id]: result.ok
                ? parseShow(result.body.text)
                : { status: "error", error: result.error },
            }));
          });
        },
        [expandedId, details],
      );

      const toggleSection = useCallback((state) => {
        setCollapsedStates((current) => {
          const next = new Set(current);
          if (next.has(state)) next.delete(state);
          else next.add(state);
          return next;
        });
      }, []);

      /** Move one column to another page; the column clamps to its own range. */
      const setPage = useCallback((state, page) => {
        setPages((current) => ({ ...current, [state]: Math.max(0, page) }));
      }, []);

      /** `Show all` / `Show less` for one column, back at the first page. */
      const toggleExpand = useCallback((state) => {
        setExpandedStates((current) => {
          const next = new Set(current);
          if (next.has(state)) next.delete(state);
          else next.add(state);
          return next;
        });
        setPages((current) => ({ ...current, [state]: 0 }));
      }, []);

      /** Open the full KanbanPlus Web board in a new tab. */
      const openFullBoard = useCallback(() => {
        const launch = fullBoardLaunch.current;
        if (launch.opening || fullBoard.status === "opening") return;
        launch.opening = true;
        const tab = openBlankTab();
        launch.tab = tab;
        setFullBoard({ status: "opening" });
        void startFullBoard().then((result) => {
          if (!launch.mounted) {
            // The panel is gone: close the blank tab if unmount did not, and
            // ignore the late answer instead of navigating or setting state.
            if (launch.tab === tab) {
              closeTab(tab);
              launch.tab = null;
            }
            return;
          }
          const releaseTab = () => {
            if (launch.tab === tab) launch.tab = null;
          };
          if (!result.ok) {
            closeTab(tab);
            releaseTab();
            launch.opening = false;
            setFullBoard({ status: "error", error: result.error });
            return;
          }
          const validated = validateFullBoardUrl(result.url);
          if (!validated.ok) {
            // Do not let a bad scheme reach location.href or the fallback link.
            closeTab(tab);
            releaseTab();
            launch.opening = false;
            setFullBoard({ status: "error", error: validated.error });
            return;
          }
          const opened = openBoardTab(tab, validated.url);
          releaseTab();
          launch.opening = false;
          setFullBoard(
            opened
              ? { status: "idle" }
              : {
                  status: "ready",
                  url: validated.url,
                  mode: result.mode,
                },
          );
        });
      }, [fullBoard.status]);

      const projects = useMemo(
        () => (board === null ? [] : projectsOf(board)),
        [board],
      );
      const workspaceProject = useMemo(
        () => projectFromWorkspace(cwd, projects),
        [cwd, projects],
      );
      const project =
        projectChoice === undefined ? workspaceProject : projectChoice;
      const [pulseRange, setPulseRange] = useState(readPulseRange);
      const [pulseDraft, setPulseDraft] = useState(pulseRange);
      const [pulseRangeError, setPulseRangeError] = useState(null);
      const [cockpitNonce, setCockpitNonce] = useState(0);
      // Live + 24h telemetry scoped by the Host to the same project the board
      // list is filtered to. It polls on its own clock; see `useCockpit`.
      const cockpit = useCockpit(project, pulseRange, cockpitNonce);
      // Cockpit-only interaction state. Appended after the board hooks so the
      // existing hook slots keep their order.
      const [hiddenActions, setHiddenActions] = useState(() => new Set());
      const [tip, setTip] = useState(null);
      // A tooltip capped to a short viewport has to be reachable by the
      // pointer so its overflow can be scrolled. Leaving the dot keeps the tip
      // open for a short grace period; entering the tip (or moving focus into
      // it) cancels the close, and scrolling the board closes it at once. The
      // pointer and keyboard focus each keep the tip alive independently; it
      // only starts closing once both have left. Enter and Space open the
      // dot's card; ArrowDown moves focus into its own tooltip after it mounts.
      // While that tooltip holds keyboard focus, hovering another dot must not
      // swap the card being read (and Escape must still return to its dot).
      const scatterTipTimer = useRef(null);
      const scatterTooltipRef = useRef(null);
      const scatterTipTriggerRef = useRef(null);
      const scatterPointerInside = useRef(false);
      const scatterFocusInside = useRef(false);
      const scatterFocusPending = useRef(false);
      const scatterSkipFocusOpen = useRef(false);
      const scatterTooltipFocused = useRef(false);
      const scatterTipUi = {
        tooltipRef: scatterTooltipRef,
        triggerRef: scatterTipTriggerRef,
        pointerInside: scatterPointerInside,
        focusInside: scatterFocusInside,
        focusPending: scatterFocusPending,
        skipFocusOpen: scatterSkipFocusOpen,
        tooltipFocused: scatterTooltipFocused,
      };
      const cancelScatterTipClose = useCallback(() => {
        if (scatterTipTimer.current !== null) {
          clearTimeout(scatterTipTimer.current);
          scatterTipTimer.current = null;
        }
      }, []);
      const closeScatterTip = useCallback(() => {
        cancelScatterTipClose();
        scatterPointerInside.current = false;
        scatterFocusInside.current = false;
        scatterFocusPending.current = false;
        scatterTipTriggerRef.current = null;
        scatterSkipFocusOpen.current = false;
        scatterTooltipFocused.current = false;
        setTip(null);
      }, [cancelScatterTipClose]);
      const keepScatterTipOpen = useCallback(() => {
        cancelScatterTipClose();
      }, [cancelScatterTipClose]);
      const closeScatterTipSoon = useCallback(
        (event) => {
          const related = event?.relatedTarget;
          if (
            related &&
            typeof related.closest === "function" &&
            (related.closest(".kp-scatter-tooltip") ||
              related.closest("[data-dot]"))
          ) {
            cancelScatterTipClose();
            return;
          }
          cancelScatterTipClose();
          if (scatterPointerInside.current || scatterFocusInside.current) {
            return;
          }
          scatterTipTimer.current = setTimeout(() => {
            scatterTipTimer.current = null;
            scatterTooltipFocused.current = false;
            setTip(null);
          }, 140);
        },
        [cancelScatterTipClose],
      );
      useEffect(() => {
        if (!scatterFocusPending.current) return;
        const node = scatterTooltipRef.current;
        if (!node || typeof node.focus !== "function") return;
        scatterFocusPending.current = false;
        node.focus();
      }, [tip]);
      useEffect(
        () => () => {
          cancelScatterTipClose();
        },
        [cancelScatterTipClose],
      );
      const [cockpitCollapsed, setCockpitCollapsed] =
        useState(readCockpitCollapsed);
      const { mode: themeMode, dark, cycleMode: cycleTheme } = usePanelTheme();
      // Follow mode must keep the Host's live tokens, including third-party
      // dark themes. Only explicit modes select a fixed panel palette.
      const fixedDark = themeMode !== "system" && dark;
      const P = fixedDark ? DARK : T;
      const toggleCockpit = useCallback(() => {
        setCockpitCollapsed((current) => {
          const next = !current;
          writeCockpitCollapsed(next);
          return next;
        });
      }, []);
      const applyPulseRange = useCallback(() => {
        if (pulseDraft === null) return;
        const error = validatePulseRange(pulseDraft.from, pulseDraft.to);
        setPulseRangeError(error);
        if (error) return;
        const from = new Date(pulseDraft.from).toISOString();
        const to = new Date(pulseDraft.to).toISOString();
        const next = { from, to };
        setPulseRange(next);
        setCockpitNonce((value) => value + 1);
        writePulseRange(next);
      }, [pulseDraft]);
      const resetPulseRange = useCallback(() => {
        setPulseRange(null);
        setPulseDraft(null);
        setPulseRangeError(null);
        setCockpitNonce((value) => value + 1);
        writePulseRange(null);
      }, []);
      useCockpitStyle();
      const filters = useMemo(() => ({ query, project }), [query, project]);
      const filtered = useMemo(
        () => (board === null ? null : applyFilters(board, filters)),
        [board, filters],
      );
      const total = filtered === null ? 0 : countOf(filtered);
      const grandTotal = board === null ? 0 : countOf(board);
      /** The visible board is narrowed — by a choice or by the workspace default. */
      const scoped = query !== "" || project !== null;

      /** A scatter dot opens its card; a collapsed column is revealed first. */
      const openCardFromCockpit = useCallback(
        (id) => {
          const state = STATES.find((name) =>
            (board?.[name] ?? []).some((item) => item.id === id),
          );
          if (state !== undefined) {
            setCollapsedStates((current) => {
              if (!current.has(state)) return current;
              const next = new Set(current);
              next.delete(state);
              return next;
            });
          }
          toggleCard(id);
        },
        [board, toggleCard],
      );

      const cockpitFrame = cockpit?.data ?? null;
      const scopedFrame =
        cockpitFrame !== null && (cockpitFrame.project ?? null) === project
          ? cockpitFrame
          : null;
      const currentCockpitKey = pulseScopeKey(project, pulseRange);
      // Only a frame tagged with the active range may supply the historical
      // numbers. Untagged legacy frames count for the default range only.
      const frameMatchesRange =
        scopedFrame !== null &&
        (cockpit?.key === undefined
          ? pulseRange === null
          : cockpit.key === currentCockpitKey);
      const historyPulse =
        frameMatchesRange &&
        scopedFrame.last24h &&
        typeof scopedFrame.last24h === "object"
          ? scopedFrame.last24h
          : null;
      // The line belongs to the same tagged frame as the historical pulse: a
      // previous range's samples must never show up under the new axis.
      const runtimeSeries =
        historyPulse !== null &&
        scopedFrame.runtimeSeries &&
        typeof scopedFrame.runtimeSeries === "object"
          ? scopedFrame.runtimeSeries
          : null;
      // The live row belongs to the project scope, not to a time range: keep it
      // visible while a new range loads or when that request fails.
      const live =
        scopedFrame?.live && typeof scopedFrame.live === "object"
          ? scopedFrame.live
          : project === null && board?.live && typeof board.live === "object"
            ? board.live
            : null;
      // The default 24h board snapshot may stand in only before the cockpit has
      // answered for the default range. An active custom range never borrows
      // those numbers while loading or after a failure.
      const fallbackHistory =
        project === null &&
        pulseRange === null &&
        scopedFrame === null &&
        board?.last24h
          ? {
              project: null,
              live: board.live ?? null,
              last24h: board.last24h,
              runtimeSeries: board.runtimeSeries ?? null,
            }
          : null;
      const pulse = historyPulse ?? fallbackHistory?.last24h ?? null;
      const historyError =
        cockpit?.status === "error" ? errorText(cockpit.error) : null;
      const cockpitPending =
        cockpit?.status === "loading" || cockpit?.rangeLoading === true;
      // A ready answer only counts for the range it was requested for. The
      // frame before the new request's effect runs still belongs to the old
      // key and must keep saying "Loading…" until that request starts.
      const cockpitSettled =
        !cockpitPending &&
        cockpit?.status === "ready" &&
        (cockpit?.key === undefined
          ? pulseRange === null
          : cockpit.key === currentCockpitKey);
      const historyLoading =
        pulse === null && historyError === null && !cockpitSettled;
      const historyUnavailable =
        pulse === null &&
        live === null &&
        historyError === null &&
        cockpitSettled;
      const showCockpit =
        pulse !== null ||
        live !== null ||
        pulseRange !== null ||
        historyError !== null ||
        historyLoading ||
        historyUnavailable;
      const inputPulse =
        pulse ??
        (pulseDraft
          ? { from: pulseDraft.from, to: pulseDraft.to }
          : {
              from: new Date(Date.now() - 86_400_000).toISOString(),
              to: new Date().toISOString(),
            });
      const rangeControls = showCockpit
        ? cockpitRangeControls({
            pulse: inputPulse,
            draft: pulseDraft,
            error: pulseRangeError,
            onFrom: (from) =>
              setPulseDraft((current) => ({
                from,
                to: current?.to ?? localInputValue(inputPulse.to),
              })),
            onTo: (to) =>
              setPulseDraft((current) => ({
                from: current?.from ?? localInputValue(inputPulse.from),
                to,
              })),
            onApply: applyPulseRange,
            onReset: resetPulseRange,
          })
        : null;

      return h(
        "div",
        {
          className: "kp-board-shell",
          "data-kp-theme": dark ? "dark" : "light",
          "data-kp-theme-mode": themeMode,
          style: {
            display: "flex",
            flexDirection: "column",
            height: "100%",
            minHeight: 0,
            background: P.base,
            color: P.text,
            ...panelThemeStyle(themeMode, dark),
            ...cockpitThemeStyle(dark),
          },
        },
        h(
          "div",
          {
            className: "kp-console",
          },
          h(
            "div",
            { className: "kp-console-head" },
            h(
              "div",
              { className: "kp-brand" },
              h(
                "span",
                { className: "kp-brand-mark" },
                h(KanbanGlyph, { size: 18 }),
              ),
              h(
                "div",
                { className: "kp-brand-copy" },
                h("span", { className: "kp-brand-title" }, "KanbanPlus"),
                h(
                  "span",
                  { className: "kp-brand-meta" },
                  h(
                    "span",
                    null,
                    scoped
                      ? `${total} of ${grandTotal}`
                      : `${grandTotal} cards`,
                  ),
                  h("i"),
                  h("span", null, at !== null ? timeAgo(at) : "connecting"),
                ),
              ),
            ),
            h(
              "div",
              { className: "kp-header-actions" },
              iconButton(
                `Theme: ${THEME_LABEL[themeMode]}`,
                cycleTheme,
                false,
                {
                  dark: fixedDark,
                  action: "cycle-theme",
                  className: "kp-theme-toggle",
                },
              ),
              iconButton(
                fullBoard.status === "opening" ? "Starting…" : "Full board ↗",
                openFullBoard,
                false,
                { dark: fixedDark, className: "kp-fullboard" },
              ),
            ),
          ),
          h(
            "div",
            { className: "kp-filterbar" },
            searchInput(query, setQuery, fixedDark),
            h(
              "div",
              {
                role: "group",
                "aria-label": "Project filters",
                "data-project-filter": "true",
                className: "kp-project-filter",
                style: {
                  display: "flex",
                  flexDirection: "row",
                  alignItems: "center",
                  flexWrap: "nowrap",
                  gap: 6,
                },
              },
              h(
                "span",
                {
                  className: "kp-project-label",
                  style: {
                    color: P.text3,
                    fontSize: 9,
                    fontWeight: 700,
                    letterSpacing: "0.09em",
                    textTransform: "uppercase",
                  },
                },
                "Project",
              ),
              projectSelect(
                projects,
                project,
                setProjectChoice,
                projectChoice === undefined && workspaceProject !== null,
                fixedDark,
              ),
              projectShortcut({
                label: "ALL",
                action: "project-all",
                active: project === null,
                title: "Show all projects",
                onClick: () => setProjectChoice(null),
                dark: fixedDark,
              }),
              projectShortcut({
                label: "CURRENT",
                action: "project-current",
                active:
                  workspaceProject !== null && project === workspaceProject,
                disabled: workspaceProject === null,
                title:
                  workspaceProject === null
                    ? "No project matches this session's workspace"
                    : `Show current project (${workspaceProject})`,
                onClick: () => {
                  if (workspaceProject !== null)
                    setProjectChoice(workspaceProject);
                },
                dark: fixedDark,
              }),
            ),
          ),
          fullBoard.status === "error"
            ? footerNote(
                `Could not start the full board: ${fullBoard.error}`,
                P.warn,
              )
            : null,
          fullBoard.status === "ready"
            ? footerNote(
                h(
                  "a",
                  {
                    href: fullBoard.url,
                    target: "_blank",
                    rel: "noopener noreferrer",
                    style: {
                      color: P.accent,
                      fontWeight: 500,
                      wordBreak: "break-all",
                    },
                  },
                  fullBoard.mode === "remote"
                    ? "Open the remote board ↗"
                    : "Open the full board ↗",
                ),
                P.text2,
              )
            : null,
        ),
        h(
          "div",
          {
            className: "kp-board-scroll",
            style: {
              flex: "1 1 auto",
              minHeight: 0,
              overflow: "auto",
              padding: "10px 12px 16px",
              scrollbarWidth: "thin",
            },
            onScroll: closeScatterTip,
          },
          showCockpit
            ? renderCockpit({
                live,
                pulse,
                runtimeSeries:
                  runtimeSeries ?? fallbackHistory?.runtimeSeries ?? null,
                historyLoading,
                historyUnavailable,
                historyError,
                refreshing:
                  cockpit?.status === "loading" ||
                  cockpit?.rangeLoading === true,
                receivedAt:
                  cockpit?.receivedAt ?? scopedFrame?.generatedAt ?? null,
                hiddenActions,
                setHiddenActions,
                tip,
                setTip,
                keepScatterTipOpen,
                closeScatterTipSoon,
                closeScatterTip,
                scatterTipUi,
                rangeControls,
                collapsed: Boolean(cockpitCollapsed),
                setCollapsed: toggleCockpit,
                onOpenCard: openCardFromCockpit,
                dark,
              })
            : null,
          status === "loading"
            ? h(
                "div",
                {
                  style: {
                    padding: "8px 2px",
                    font: "400 12px/1.5 inherit",
                    color: P.text3,
                  },
                },
                "Reading the board…",
              )
            : null,
          status === "error"
            ? h(
                "div",
                {
                  style: {
                    padding: "6px 2px",
                    font: "400 12px/1.5 inherit",
                    color: P.text2,
                  },
                },
                `Could not read the board: ${error}`,
              )
            : null,
          status === "ready"
            ? total === 0 && scoped
              ? h(
                  "div",
                  {
                    style: {
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      gap: 8,
                      padding: "28px 0",
                      color: P.text3,
                    },
                  },
                  h(
                    "div",
                    { style: { font: "500 12.5px/1.4 inherit" } },
                    workspaceProject !== null && projectChoice === undefined
                      ? `No cards in ${workspaceProject}.`
                      : "No cards match these filters.",
                  ),
                  // The workspace default is the only filter here: clearing it
                  // would land on the same empty view, so offer the whole board.
                  workspaceProject !== null && projectChoice === undefined
                    ? iconButton(
                        "Show all projects",
                        () => setProjectChoice(null),
                        false,
                        { dark: fixedDark },
                      )
                    : null,
                )
              : boardView(filtered, {
                  compact: false,
                  surface: fixedDark ? "dark" : "light",
                  expandedId,
                  detail: expandedId === null ? undefined : details[expandedId],
                  onToggleCard: toggleCard,
                  collapsedStates,
                  onToggleSection: toggleSection,
                  pages,
                  expandedStates,
                  onPage: setPage,
                  onToggleExpand: toggleExpand,
                })
            : null,
        ),
      );
    }

    function timeAgo(timestamp) {
      const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
      if (seconds < 5) return "just now";
      if (seconds < 60) return `${seconds}s ago`;
      const minutes = Math.round(seconds / 60);
      return `${minutes}m ago`;
    }

    /** A one-line notice under the filter bar (a launch error, a blocked tab). */
    function footerNote(content, color) {
      return h(
        "div",
        {
          style: {
            padding: "8px 2px 0",
            font: "400 11.5px/1.45 inherit",
            color,
          },
        },
        content,
      );
    }

    /* ------------------------------ header shortcut --------------------------- */

    const HEADER_SHORTCUT_CSS = `
.kp-header-shortcut {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--dsw-alias-label-secondary, currentColor);
  cursor: pointer;
  -webkit-app-region: no-drag;
  transition: background-color 140ms ease, color 140ms ease;
}
.kp-header-shortcut:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-label-primary, currentColor);
}
.kp-header-shortcut:focus-visible {
  outline: 2px solid var(--dsw-alias-interactive-bg-hover-accent, var(--dsw-alias-brand-primary, currentColor));
  outline-offset: -1px;
}
@media (prefers-reduced-motion: reduce) {
  .kp-header-shortcut { transition: none; }
}
`;

    /**
     * The permanent way into the board from the session header's top-right
     * utility row. It deliberately does not read the board: the shortcut must
     * be there before the first card exists, and also while the board request
     * is loading or failing.
     */
    function HeaderShortcut() {
      const open = useCallback(() => {
        try {
          ctxRef.current.sidebarRight.openTab(TAB_KIND);
        } catch (error) {
          console.warn("[ukb] could not open the board panel", error);
        }
      }, []);
      return h(
        "span",
        {
          style: { display: "inline-flex", alignItems: "center" },
          "data-ukb-header-shortcut": "true",
        },
        h("style", null, HEADER_SHORTCUT_CSS),
        h(
          "button",
          {
            type: "button",
            className: "kp-header-shortcut",
            "aria-label": "Open KanbanPlus board",
            title: "Open KanbanPlus board",
            onClick: open,
          },
          h(KanbanGlyph, { size: 16 }),
        ),
      );
    }

    /* ---------------------------------- chip ---------------------------------- */

    function BoardChip(props = {}) {
      const { status, board } = useBoard();
      const cwd = useSessionCwd(props);
      // The chip and the panel answer the same question — what is left here? —
      // so both read the Session workspace's project through the same rule. No
      // match means the whole board, which is what this chip always showed.
      const project = useMemo(
        () =>
          board === null ? null : projectFromWorkspace(cwd, projectsOf(board)),
        [board, cwd],
      );
      const open = useCallback(() => {
        try {
          ctxRef.current.sidebarRight.openTab(TAB_KIND);
        } catch (error) {
          console.warn("[ukb] could not open the board panel", error);
        }
      }, []);
      if (status !== "ready") return null;
      const counts = ["doing", "todo", "review"].map((state) => [
        state,
        board[state].filter(
          (card) => project === null || card.project === project,
        ).length,
      ]);
      if (counts.every(([, count]) => count === 0)) return null;
      return h(
        "button",
        {
          type: "button",
          onClick: open,
          title:
            project === null
              ? "Open the kanban board"
              : `Open the kanban board — ${project} (this workspace)`,
          style: {
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            margin: "0 0 6px 2px",
            padding: "3px 9px",
            borderRadius: 999,
            border: `1px solid ${T.border1}`,
            background: T.layer1,
            color: T.text,
            font: "500 11px/1.2 inherit",
            cursor: "pointer",
          },
        },
        h("span", { style: { color: T.text3, fontWeight: 500 } }, "kanban"),
        project !== null
          ? h(
              "span",
              {
                style: {
                  font: META_FONT,
                  color: T.text3,
                  maxWidth: 110,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                },
              },
              project,
            )
          : null,
        ...counts.map(([state, count]) =>
          h(
            "span",
            {
              key: state,
              style: {
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                color: count === 0 ? T.caption : T.text,
              },
            },
            h("span", {
              style: {
                width: 5,
                height: 5,
                borderRadius: 999,
                background: STATE_COLOR[state],
                opacity: count === 0 ? 0.4 : 1,
              },
            }),
            `${STATE_LABEL[state].toLowerCase()} ${count}`,
          ),
        ),
      );
    }

    /* -------------------------------- tool view ------------------------------- */

    function textOf(value) {
      if (typeof value === "string") return value;
      if (!Array.isArray(value)) return "";
      let out = "";
      for (const block of value) {
        if (block && block.type === "text" && typeof block.text === "string") {
          out += (out === "" ? "" : "\n") + block.text;
        }
      }
      return out;
    }

    function argsOf(props) {
      const block = props && props.block;
      if (!block) return {};
      if (typeof block.argsRaw === "string") {
        try {
          return JSON.parse(block.argsRaw);
        } catch {
          return {};
        }
      }
      return {};
    }

    function output(text) {
      const lines = text.split("\n");
      const shown = lines.slice(0, 24);
      return h(
        "pre",
        {
          style: {
            margin: "6px 0 0",
            padding: "7px 9px",
            borderRadius: 9,
            background: T.layer1,
            border: `1px solid ${T.border1}`,
            font: "400 11.5px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            maxHeight: 220,
            overflow: "auto",
          },
        },
        shown.join("\n") + (lines.length > shown.length ? "\n…" : ""),
      );
    }

    function header(action, extra) {
      return h(
        "div",
        {
          style: {
            display: "flex",
            alignItems: "center",
            gap: 6,
            flexWrap: "wrap",
          },
        },
        h("span", { style: { font: "600 12px/1.2 inherit" } }, "kanban"),
        chip(action ? String(action) : "ukb", { strong: true }),
        ...extra,
      );
    }

    function UkbView(props) {
      try {
        const args = argsOf(props);
        const action = typeof args.action === "string" ? args.action : "ukb";
        const extra = [];
        if (args.id !== undefined)
          extra.push(chip(`#${args.id}`, { mono: true }));
        if (Array.isArray(args.ids) && args.ids.length > 0)
          extra.push(
            chip(args.ids.map((id) => `#${id}`).join(" "), { mono: true }),
          );
        if (typeof args.column === "string") extra.push(chip(args.column));
        if (typeof args.project === "string") extra.push(chip(args.project));

        if (props.phase !== "result") {
          return h(
            "div",
            { style: { padding: "4px 2px" } },
            header(action, extra),
          );
        }

        const text = textOf(props.block && props.block.content);
        let parsed = null;
        if (text.trim().startsWith("{")) {
          try {
            parsed = boardOf(JSON.parse(text));
          } catch {
            parsed = null;
          }
        }

        if (props.block && props.block.isError) {
          return h(
            "div",
            { style: { padding: "4px 2px" } },
            header(action, [...extra, chip("failed", { color: T.danger })]),
            output(text),
          );
        }

        return h(
          "div",
          { style: { padding: "4px 2px", minWidth: 0 } },
          header(action, extra),
          parsed
            ? boardView(parsed, { compact: true, limit: 6 })
            : output(text),
        );
      } catch (error) {
        return h(
          "div",
          {
            style: {
              padding: "4px 2px",
              font: "400 12px/1.4 inherit",
              color: T.text2,
            },
          },
          `ukb result could not be rendered: ${String(error && error.message ? error.message : error)}`,
        );
      }
    }

    return {
      inject: ["slots", "sidebarRight", "sidebarRightTabs"],
      /**
       * Test seam. The Client loader reads only `inject` and `apply`; the unit
       * test reaches the pure workspace → project mapping through the factory
       * because a browser bundle cannot import its Node-testable siblings.
       */
      internals: {
        projectFromWorkspace,
        startFullBoard,
        parseStrictIsoTimestamp,
        readPulseRange,
        validatePulseRange,
        readThemeMode,
        hostColorScheme,
        panelTextMix: PANEL_TEXT_MIX,
        cockpitCss: COCKPIT_CSS,
      },
      apply(ctx) {
        ctxRef.current = ctx;
        ctx.effect(() =>
          ctx.sidebarRightTabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            title: () => "KanbanPlus",
            guide: [
              {
                id: "ukb-board",
                order: 60,
                title: () => "KanbanPlus board",
                description: () => "Live board columns, filters and counts",
                icon: KanbanGlyph,
              },
            ],
          }),
        );
        ctx.effect(() =>
          ctx.slots.inject("sidebar.right.pane.tab", () =>
            ctx.slots.register(
              { name: "sidebar.right.pane.tab", key: TAB_ID },
              BoardPanel,
            ),
          ),
        );
        ctx.effect(() =>
          ctx.slots.inject("conversation.session.header.utilities", () =>
            ctx.slots.register(
              {
                name: "conversation.session.header.utilities",
                id: "ukb-quick-entry",
                order: 30,
              },
              HeaderShortcut,
            ),
          ),
        );
        ctx.effect(() =>
          ctx.slots.inject("conversation.composer.dock", () =>
            ctx.slots.register(
              { name: "conversation.composer.dock", id: "ukb-chip", order: 20 },
              BoardChip,
            ),
          ),
        );
        ctx.effect(() =>
          ctx.slots.inject("tool.call.toolview", () =>
            ctx.slots.register(
              { name: "tool.call.toolview", key: "ukb" },
              UkbView,
            ),
          ),
        );
      },
    };
  },
});
