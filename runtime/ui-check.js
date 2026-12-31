// Copyright (c) 2026 JADEV GROUP SARL
// SPDX-License-Identifier: Apache-2.0
//
// The layout check of `cypress_run {ui: true}`. cypress-mcp puts this file
// before support.js in the browser bundle only when the check is asked for.
//
// globalThis.__cypressMcpUi.check(win, tools) looks at the app's page and
// resolves with what a person would see as broken: an element under another
// one, text cut off, content past the right edge, text too pale to read, a
// target too small to hit, a stretched picture, text that never appears, and
// overlaps that only show while something moves. The browser answers what
// covers what (elementsFromPoint), so stacking contexts, clipping and z-index
// need no model here.
//
// Four steps:
// 1. reveal: when texts wait at opacity 0, scroll through the page for real,
//    so that what fades in on scroll does;
// 2. settle: wait until nothing a script moves is moving, watching for overlaps;
// 3. measure, in one synchronous call: animations are paused and moved to
//    their end and to moments on the way, then put back where they were;
// 4. pictures: for text over a picture or a gradient, take a screenshot with
//    that text made transparent and read the pixels behind it.
//
// The scroll position, the animations and the styles are restored. Not seen:
// closed shadow roots, frames of another site, and the contrast of text over a
// video or, without tools.capture, over any picture; those texts are counted.
//
// Plain ES2018 in one IIFE, like support.js.
(function () {
  "use strict";

  var LIMITS = {
    elements: 4000,
    findings: 40,
    screens: 40,
    animations: 200,
    siblings: 60,
    text: 40,
    frames: 5,
    /** Real scrolls: for the reveal, and for text over pictures */
    reveals: 40,
    scrolls: 25,
    revealMs: 3000,
    settleMs: 1200,
    ms: 1500,
    picturesMs: 4000,
  };
  /** Pause for the page to notice a scroll or a script to move something. */
  var TICK_MS = 50;
  /** One is not enough: what moves there and back hardly moves at the turn. */
  var QUIET_TICKS = 2;
  var BY_SCRIPT = ", while a script moves it";
  /** Moments of the animations looked at, besides their end. */
  var MOTION_STEPS = 8;
  /** WCAG 2.2, 2.5.8 Target Size (Minimum). */
  var TARGET_PX = 24;

  var TARGETS =
    "a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[tabindex]:not([tabindex='-1'])";
  /** Meant to sit on top of the page. Fixed and sticky elements are too. */
  var OVERLAYS =
    "dialog,[role=dialog],[role=alertdialog],[aria-modal=true],[role=menu],[role=listbox],[role=tooltip],[role=alert],[role=status],[popover]";
  var TEST_ATTRIBUTES = ["data-cy", "data-test", "data-testid"];
  var IGNORED_TAGS = /^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT|BR|HEAD|LINK|META)$/i;
  var PICTURE_TAGS = /^(IMG|VIDEO|CANVAS|SVG|IFRAME|PICTURE)$/i;
  var LAYOUT_PROPERTY =
    /^(?:width|height|top|left|right|bottom|inset|margin|padding|fontSize|minWidth|maxWidth|minHeight|maxHeight)/;
  var SEVERITY_ORDER = { error: 0, warning: 1, info: 2 };

  globalThis.__cypressMcpUi = { check: check };

  /**
   * @param {Window} win the app's window
   * @param {{ capture?: () => Promise<string | null> }} [tools] capture: the
   *   viewport of `win` as an image URL, or null when the browser cannot
   * @returns {Promise<{ viewport: string, elements: number, undecided: number,
   *   frames: number, partial: boolean, more: number, findings: { kind: string,
   *   severity: string, element: string, text: string, message: string }[] }>}
   */
  async function check(win, tools) {
    var page = pageOf(win, "");
    var scroll = { x: win.scrollX, y: win.scrollY };
    try {
      await reveal(page);
      scrollTo(win, scroll.x, scroll.y);
      await settle(page);
      measure(page);
      await checkPictures(page, tools && tools.capture);
    } finally {
      scrollTo(win, scroll.x, scroll.y);
    }

    page.findings.sort(function (a, b) {
      return SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    });
    return {
      viewport: win.innerWidth + "x" + win.innerHeight,
      elements: page.elements,
      undecided: page.undecided,
      frames: page.frames,
      partial: page.partial,
      more: Math.max(0, page.findings.length - LIMITS.findings),
      findings: page.findings.slice(0, LIMITS.findings),
    };
  }

  /** The synchronous part: no frame is drawn between its first and last line. */
  function measure(page) {
    var win = page.win;
    page.deadline = page.deadline || performance.now() + LIMITS.ms;
    page.endless = endlessTargets(page);
    var scroll = { x: win.scrollX, y: win.scrollY };
    // The settled page first: a test often ends while something still fades in.
    var motion = freeze(page);
    var hits = hitEverything(page);
    try {
      var frames = checkSettledPage(page);
      scrollTo(win, scroll.x, scroll.y);
      checkMotion(page, motion.finite, motion.endless);
      frames.forEach(function (frame) {
        checkFrame(page, frame);
      });
    } finally {
      hits.restore();
      scrollTo(win, scroll.x, scroll.y);
      motion.restore();
    }
  }

  /**
   * elementsFromPoint leaves out what has pointer-events: none, although it is
   * painted like the rest. For one synchronous step nothing has it, through a
   * stylesheet that is in no element, and page.through says which had.
   */
  function hitEverything(page) {
    var roots = [page.doc];
    page.through = new Set();
    (function visit(el) {
      if (page.win.getComputedStyle(el).pointerEvents === "none") page.through.add(el);
      if (el.shadowRoot) roots.push(el.shadowRoot);
      childrenOf(el).forEach(visit);
    })(page.doc.body);
    if (page.through.size === 0 || !page.doc.adoptedStyleSheets) {
      return { restore: function () {} };
    }
    var sheet = new page.win.CSSStyleSheet();
    sheet.replaceSync("*{pointer-events:auto!important}");
    roots.forEach(function (root) {
      root.adoptedStyleSheets = Array.from(root.adoptedStyleSheets).concat(sheet);
    });
    return {
      restore: function () {
        roots.forEach(function (root) {
          root.adoptedStyleSheets = Array.from(root.adoptedStyleSheets).filter(
            function (other) {
              return other !== sheet;
            },
          );
        });
      },
    };
  }

  /**
   * Pauses the animations: those with an end at their end, the others at their
   * start, since where they happen to be would give another answer on every run.
   */
  function freeze(page) {
    var animations = pageAnimations(page);
    var reveals = scrollReveals(page);
    var before = animations.map(function (animation) {
      return { time: animation.currentTime, running: animation.playState === "running" };
    });
    var finite = animations.filter(function (animation) {
      return isFinite(endOf(animation));
    });
    var endless = animations.filter(function (animation) {
      return !isFinite(endOf(animation));
    });
    animations.concat(reveals).forEach(function (animation) {
      animation.pause();
    });
    seek(finite, Infinity);
    seekTurn(endless, 0);
    reveals.forEach(function (animation) {
      animation.currentTime = animation.effect.getComputedTiming().endTime;
    });
    return {
      finite: finite,
      endless: endless,
      restore: function () {
        animations.forEach(function (animation, i) {
          animation.currentTime = before[i].time;
          // play() would start a finished animation again: it stays on its last frame.
          if (before[i].running) animation.play();
        });
        // Follows the scroll position again.
        reveals.forEach(function (animation) {
          animation.play();
        });
      },
    };
  }

  /** The page inside a frame, as a page of its own with its frame's name in front. */
  function checkFrame(page, el) {
    var win = null;
    try {
      win = el.contentWindow;
      if (!win.document.body) return;
    } catch {
      // Another site: the browser does not let anyone look inside.
      page.frames++;
      return;
    }
    if (page.path || page.framesChecked >= LIMITS.frames || outOfTime(page)) {
      page.partial = true;
      return;
    }
    page.framesChecked++;
    var frame = pageOf(win, selectorOf(el) + " >> ");
    frame.deadline = page.deadline;
    measure(frame);
    page.findings = page.findings.concat(frame.findings);
    page.elements += frame.elements;
    page.undecided += frame.undecided + frame.pictures.length;
    page.partial = page.partial || frame.partial;
    page.frames += frame.frames;
  }

  // ---- before measuring -----------------------------------------------------

  /** Scrolls through the page when texts wait at opacity 0 to be scrolled to. */
  async function reveal(page) {
    if (invisibleTexts(page).length === 0) return;
    var end = performance.now() + LIMITS.revealMs;
    for (var step = 0; step < LIMITS.reveals && performance.now() < end; step++) {
      var top = step * page.height * 0.8;
      if (top >= page.doc.documentElement.scrollHeight) return;
      scrollTo(page.win, 0, top);
      await drawn(page);
    }
    // Too long a page: what is still invisible may only be too far down.
    page.partial = true;
    page.revealed = false;
  }

  /**
   * Waits until the page is still. The browser's own animations do not count:
   * they are moved by hand later. What a script moves (GSAP, a spring, a
   * carousel) cannot be, so it is watched while it plays. What still moves when
   * the wait is over is kept in page.moving: where it is now means nothing.
   */
  async function settle(page) {
    var end = performance.now() + LIMITS.settleMs;
    var before = positions(page);
    var seen = new Map();
    var moved = false;
    var quiet = 0;
    while (quiet < QUIET_TICKS && performance.now() < end) {
      await drawn(page);
      var now = positions(page);
      var moving = changed(before, now);
      before = now;
      quiet = moving.size === 0 ? quiet + 1 : 0;
      if (quiet > 0) continue;
      moved = true;
      page.moving = moving;
      coveredNow(page).forEach(function (cover, el) {
        if (!seen.has(el)) seen.set(el, cover);
      });
    }
    if (quiet === QUIET_TICKS) page.moving = new Set();
    if (!moved) return;
    var settled = coveredNow(page);
    seen.forEach(function (cover, el) {
      // A splash screen or a toast that is gone was not in the way for long.
      if (!el.isConnected || !cover.el.isConnected) return;
      if (settled.has(el) && !inMotion(page, el, settled.get(el))) return;
      reportCovered(page, { el: el }, cover, "covered-in-motion", "warning", BY_SCRIPT);
    });
  }

  /** Whether a script was still moving an element, or what covers it, at the end. */
  function inMotion(page, el, cover) {
    for (var n = el; n; n = parentOf(n)) if (page.moving.has(n)) return true;
    for (var c = cover.el; c; c = parentOf(c)) if (page.moving.has(c)) return true;
    return false;
  }

  /** coveredInView outside measure(). */
  function coveredNow(page) {
    var hits = hitEverything(page);
    try {
      return coveredInView(page);
    } finally {
      hits.restore();
    }
  }

  /** Where everything on screen is, apart from what the browser animates. */
  function positions(page) {
    var animated = new Set(
      pageAnimations(page).map(function (animation) {
        return animation.effect.target;
      }),
    );
    var places = new Map();
    collect(page).forEach(function (item) {
      if (item.rect.bottom <= 0 || item.rect.top >= page.height) return;
      for (var n = item.el; n; n = parentOf(n)) if (animated.has(n)) return;
      places.set(
        item.el,
        round(item.rect.left) + "," + round(item.rect.top) + "," + round(item.opacity),
      );
    });
    return places;
  }

  /** What moved, appeared or went away between two looks at the page. */
  function changed(before, now) {
    var elements = new Set();
    now.forEach(function (place, el) {
      if (before.get(el) !== place) elements.add(el);
    });
    before.forEach(function (place, el) {
      if (!now.has(el)) elements.add(el);
    });
    return elements;
  }

  /**
   * Waits a moment and until the page was drawn twice: what a page does when an
   * element comes into view starts with a frame, and a busy machine draws late.
   */
  function drawn(page) {
    var frames = new Promise(function (resolve) {
      page.win.requestAnimationFrame(function () {
        page.win.requestAnimationFrame(resolve);
      });
    });
    return Promise.all([wait(TICK_MS), Promise.race([frames, wait(TICK_MS * 6)])]);
  }

  function wait(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function pageOf(win, path) {
    return {
      /** Selector of the frame the page is in, "" for the app's own page */
      path: path,
      win: win,
      doc: win.document,
      width: win.document.documentElement.clientWidth || win.innerWidth,
      height: win.innerHeight,
      /** Set when measuring starts: the waits before it do not count */
      deadline: 0,
      color: colorReader(win.document),
      findings: [],
      seen: {},
      elements: 0,
      undecided: 0,
      /** Texts over a picture or gradient, for checkPictures */
      pictures: [],
      revealed: true,
      /** What a script was still moving when settle() gave up waiting */
      moving: new Set(),
      /** Elements with pointer-events: none, see hitEverything */
      through: new Set(),
      /** Frames of another site */
      frames: 0,
      framesChecked: 0,
      partial: false,
    };
  }

  function report(page, kind, severity, el, message) {
    var element = page.path + selectorOf(el);
    // One element, one finding of a kind: the first is the most direct one.
    var seen = page.seen[kind] || (page.seen[kind] = new Set());
    if (seen.has(el)) return;
    seen.add(el);
    page.findings.push({
      kind: kind,
      severity: severity,
      element: element,
      text: labelOf(el),
      message: message,
    });
  }

  function outOfTime(page) {
    if (performance.now() < page.deadline) return false;
    page.partial = true;
    return true;
  }

  // ---- the settled page ---------------------------------------------------

  function checkSettledPage(page) {
    var items = collect(page);
    page.elements = items.length;
    var targets = items.filter(function (item) {
      return item.target;
    });

    checkSideways(page, items);
    items.forEach(function (item) {
      checkCutText(page, item);
      checkPicture(page, item);
      checkTargetSize(page, item, targets);
    });
    checkAlignment(page, items);
    checkEveryScreen(page, items);
    (page.revealed ? invisibleTexts(page) : []).forEach(function (el) {
      report(
        page,
        "invisible",
        "warning",
        el,
        "still at opacity 0 after the page was scrolled to its end",
      );
    });
    return items
      .filter(function (item) {
        return /^I?FRAME$/.test(item.el.tagName);
      })
      .map(function (item) {
        return item.el;
      });
  }

  /**
   * Elements with text that take their place in the page and are at opacity 0.
   * A closed menu or the next slide is out of the flow or marked as hidden.
   */
  function invisibleTexts(page) {
    var found = [];
    (function visit(el) {
      childrenOf(el).forEach(function (child) {
        if (IGNORED_TAGS.test(child.tagName) || /^svg$/i.test(child.tagName)) return;
        var style = page.win.getComputedStyle(child);
        if (style.display === "none" || child.matches("[aria-hidden=true],[inert]"))
          return;
        if (Number(style.opacity) >= 0.02) {
          visit(child);
          return;
        }
        var rect = child.getBoundingClientRect();
        if (
          /static|relative/.test(style.position) &&
          style.visibility === "visible" &&
          rect.width > 1 &&
          rect.height > 1 &&
          child.textContent.trim() !== ""
        ) {
          found.push(child);
        }
      });
    })(page.doc.body);
    return found;
  }

  /**
   * What can be seen or used, in document order, with what its ancestors
   * decide for it: opacity, the box that clips it, the overlay it is in.
   */
  function collect(page) {
    var items = [];
    var win = page.win;
    // Read before measure() paused them: a paused one is not found again.
    var endless = page.endless || endlessTargets(page);

    function visit(el, inherited) {
      if (items.length >= LIMITS.elements) {
        page.partial = true;
        return;
      }
      if (IGNORED_TAGS.test(el.tagName)) return;
      var style = win.getComputedStyle(el);
      if (style.display === "none") return;
      var contents = style.display === "contents";
      // Also false inside a closed <details> or content-visibility: hidden.
      if (!contents && el.checkVisibility && !el.checkVisibility()) return;

      var opacity = inherited.opacity * Number(style.opacity);
      if (opacity < 0.02) return;
      var rect = el.getBoundingClientRect();
      if (!contents && hiddenForScreenReaders(style, rect)) return;

      var item = {
        el: el,
        style: style,
        rect: rect,
        opacity: opacity,
        clip: inherited.clip,
        endless: inherited.endless || endless.has(el),
        // The nearest one, as overlayOf finds it for the element on top.
        overlay:
          /^(fixed|sticky)$/.test(style.position) || el.matches(OVERLAYS)
            ? el
            : inherited.overlay,
        hasText: hasOwnText(el),
        target: el.matches(TARGETS),
      };
      if (
        style.visibility === "visible" &&
        rect.width > 1 &&
        rect.height > 1 &&
        // A skip link parked off the page is not on it.
        rect.right + win.scrollX > 0 &&
        rect.bottom + win.scrollY > 0
      ) {
        items.push(item);
      }
      // The parts of an icon are not elements of the page.
      if (/^svg$/i.test(el.tagName)) return;

      var down = {
        opacity: opacity,
        endless: item.endless,
        overlay: item.overlay,
        clip: /hidden|clip/.test(style.overflowY)
          ? { el: el, lines: Number(style.webkitLineClamp) > 0 }
          : /auto|scroll/.test(style.overflowY)
            ? null
            : inherited.clip,
      };
      childrenOf(el).forEach(function (child) {
        visit(child, down);
      });
    }

    childrenOf(page.doc.body).forEach(function (child) {
      visit(child, { opacity: 1, endless: false, overlay: null, clip: null });
    });
    return items;
  }

  /** The usual ways to keep text for screen readers only. */
  function hiddenForScreenReaders(style, rect) {
    return (
      ((rect.width <= 1 || rect.height <= 1) && /hidden|clip/.test(style.overflowX)) ||
      /inset\((?:50|100)%/.test(style.clipPath) ||
      /rect\(0|rect\(1px/.test(style.clip)
    );
  }

  /** Content past the right edge, when the page really scrolls sideways. */
  function checkSideways(page, items) {
    if (page.doc.documentElement.scrollWidth <= page.width + 1) return;
    var outermost = [];
    items.forEach(function (item) {
      if (outermost.length >= 3 || item.rect.right <= page.width + 1) return;
      var inside = outermost.some(function (el) {
        return within(el, item.el);
      });
      if (inside || clippedSideways(page, item.el)) return;
      outermost.push(item.el);
      report(
        page,
        "off-screen",
        "error",
        item.el,
        "right edge at " +
          round(item.rect.right) +
          "px, past the " +
          page.width +
          "px viewport: the page scrolls sideways",
      );
    });
  }

  function clippedSideways(page, el) {
    for (var p = parentOf(el); p && p !== page.doc.body; p = parentOf(p)) {
      if (page.win.getComputedStyle(p).overflowX !== "visible") return true;
    }
    return false;
  }

  function checkCutText(page, item) {
    if (!item.hasText) return;
    var el = item.el;
    var style = item.style;
    var clipsLines = Number(style.webkitLineClamp) > 0;

    if (
      /hidden|clip/.test(style.overflowX) &&
      style.textOverflow !== "ellipsis" &&
      !clipsLines &&
      el.scrollWidth > el.clientWidth + 1
    ) {
      report(
        page,
        "cut-text",
        "error",
        el,
        "the text needs " +
          el.scrollWidth +
          "px, the box is " +
          el.clientWidth +
          "px wide, no ellipsis",
      );
      return;
    }

    // A tight line-height overflows by a few pixels without losing a line.
    var slack = Math.max(4, parseFloat(style.fontSize) / 2);
    if (
      /hidden|clip/.test(style.overflowY) &&
      !clipsLines &&
      el.scrollHeight > el.clientHeight + slack
    ) {
      report(
        page,
        "cut-text",
        "error",
        el,
        "the text needs " +
          el.scrollHeight +
          "px, the box is " +
          el.clientHeight +
          "px high",
      );
      return;
    }

    // Text in a marquee enters and leaves its box all the time.
    if (!item.clip || item.clip.lines || item.endless) return;
    var box = item.clip.el.getBoundingClientRect();
    if (item.rect.bottom > box.bottom + 4 && item.rect.top < box.bottom) {
      report(
        page,
        "cut-text",
        "error",
        el,
        round(item.rect.bottom - box.bottom) +
          "px cut off by " +
          selectorOf(item.clip.el),
      );
    }
  }

  function checkPicture(page, item) {
    var img = item.el;
    if (img.tagName !== "IMG") return;
    var source = img.currentSrc || img.src || "";
    // An SVG without a size of its own has no natural ratio to compare.
    if (!source || /^data:image\/svg/i.test(source) || /\.svg(?:[?#]|$)/i.test(source))
      return;
    if (!img.naturalWidth) {
      if (img.complete) report(page, "broken-image", "error", img, "did not load");
      return;
    }
    // A spacer or a tracking pixel has nothing to distort.
    if (item.style.objectFit !== "fill" || img.naturalWidth < 4) return;
    var width =
      img.clientWidth - px(item.style.paddingLeft) - px(item.style.paddingRight);
    var height =
      img.clientHeight - px(item.style.paddingTop) - px(item.style.paddingBottom);
    if (width < 4 || height < 4) return;
    var stretch = width / height / (img.naturalWidth / img.naturalHeight);
    if (Math.abs(stretch - 1) > 0.05) {
      report(
        page,
        "distorted",
        "error",
        img,
        "drawn at " +
          round(width) +
          "x" +
          round(height) +
          ", the file is " +
          img.naturalWidth +
          "x" +
          img.naturalHeight,
      );
    }
  }

  function checkTargetSize(page, item, targets) {
    if (!item.target) return;
    var el = item.el;
    var box = item.rect;
    var label =
      el.closest("label") || (el.labels && el.labels.length > 0 ? el.labels[0] : null);
    if (label) box = union(box, label.getBoundingClientRect());
    if (box.width >= TARGET_PX && box.height >= TARGET_PX) return;
    // Exceptions of the criterion: a link in a sentence, a checkbox the author
    // left to the browser, and a target with room around it.
    if (
      item.style.display === "inline" &&
      el.parentElement &&
      hasOwnText(el.parentElement)
    )
      return;
    if (/^(checkbox|radio)$/.test(el.type) && item.style.appearance === "auto") return;
    if (hasRoomAround(item, targets)) return;
    report(
      page,
      "small-target",
      "warning",
      el,
      round(box.width) + "x" + round(box.height) + "px, WCAG 2.2 asks for 24x24",
    );
  }

  /** A 24px circle on the target's centre touches no other target. */
  function hasRoomAround(item, targets) {
    var x = item.rect.left + item.rect.width / 2;
    var y = item.rect.top + item.rect.height / 2;
    return !targets.some(function (other) {
      if (related(other.el, item.el)) return false;
      var box = other.rect;
      var dx = Math.max(box.left - x, 0, x - box.right);
      var dy = Math.max(box.top - y, 0, y - box.bottom);
      return Math.sqrt(dx * dx + dy * dy) < TARGET_PX / 2;
    });
  }

  /** Equal siblings in a row, one of them 1 to 4px off: never on purpose. */
  function checkAlignment(page, items) {
    var rows = new Map();
    items.forEach(function (item) {
      var parent = parentOf(item.el);
      if (!rows.has(parent)) rows.set(parent, []);
      rows.get(parent).push(item);
    });
    rows.forEach(function (siblings) {
      if (siblings.length < 3 || siblings.length > LIMITS.siblings) return;
      siblings.forEach(function (item) {
        var tops = siblings
          .filter(function (other) {
            return (
              other !== item &&
              other.el.tagName === item.el.tagName &&
              Math.abs(other.rect.width - item.rect.width) < 1 &&
              Math.abs(other.rect.height - item.rect.height) < 1 &&
              Math.abs(other.rect.top - item.rect.top) <= 4 &&
              (other.rect.left >= item.rect.right || other.rect.right <= item.rect.left)
            );
          })
          .map(function (other) {
            return other.rect.top;
          });
        var aligned = tops.filter(function (top) {
          return Math.abs(top - tops[0]) < 0.5;
        });
        var off = Math.abs(item.rect.top - tops[0]);
        if (aligned.length < 2 || aligned.length < tops.length || off < 1) return;
        report(
          page,
          "misaligned",
          "warning",
          item.el,
          round(off) + "px off the row of " + (tops.length + 1) + " equal elements",
        );
      });
    });
  }

  // ---- what covers what, and contrast -------------------------------------

  /**
   * The browser only answers for what is in the viewport, so the page is
   * scrolled one screen at a time. Each element is looked at once, away from
   * the edges, where fixed headers and footers sit, unless the page ends there.
   * What is fixed itself does not scroll: it is looked at first.
   */
  function checkEveryScreen(page, items) {
    var win = page.win;
    var waiting = items.filter(function (item) {
      return item.hasText || item.target;
    });
    var covers = new Map();

    for (var screen = 0; waiting.length > 0; screen++) {
      if (screen >= LIMITS.screens || outOfTime(page)) {
        page.partial = true;
        break;
      }
      if (screen > 0) {
        var next = waiting[0].el.getBoundingClientRect();
        scrollTo(win, 0, win.scrollY + next.top + next.height / 2 - page.height / 2);
      }
      var first = screen === 0 ? null : waiting[0];
      var from = win.scrollY <= 0 ? 0 : page.height * 0.15;
      var atEnd = win.scrollY + page.height >= page.doc.documentElement.scrollHeight - 1;
      var to = atEnd ? page.height : page.height * 0.85;
      waiting = waiting.filter(function (item) {
        var box = item.el.getBoundingClientRect();
        var middle = box.top + box.height / 2;
        var here =
          item === first ||
          (middle > from && middle < to) ||
          (screen === 0 && isFixed(page, item.overlay));
        if (here) checkInView(page, item, covers);
        return !here;
      });
    }

    covers.forEach(function (count, overlay) {
      report(
        page,
        "overlay",
        "info",
        overlay,
        "on top of " + count + " element" + (count === 1 ? "" : "s"),
      );
    });
  }

  function isFixed(page, overlay) {
    return overlay !== null && page.win.getComputedStyle(overlay).position === "fixed";
  }

  function checkInView(page, item, covers) {
    var cover = coverOf(page, item);
    if (cover) {
      var overlay = overlayOf(page, cover.el);
      if (overlay && overlay !== item.overlay) {
        covers.set(overlay, (covers.get(overlay) || 0) + 1);
      } else if (inMotion(page, item.el, cover)) {
        reportCovered(page, item, cover, "covered-in-motion", "warning", BY_SCRIPT);
        return;
      } else {
        reportCovered(page, item, cover, "covered", "error", "");
        return;
      }
    }
    // Also under a cookie banner: the paint order still tells the colours.
    if (item.hasText) checkContrast(page, item);
  }

  function reportCovered(page, item, cover, kind, severity, when) {
    report(
      page,
      kind,
      severity,
      item.el,
      nameOf(cover.el) + " is on top of " + cover.percent + "% of it" + when,
    );
  }

  /** The element painted over this one, and how much of it, from a few points. */
  function coverOf(page, item, strict) {
    var boxes =
      item.hasText && !item.target ? textBoxes(item.el) : [usedBox(page, item.el)];
    var points = 0;
    var covered = 0;
    var top = null;
    boxes.slice(0, 6).forEach(function (box) {
      SAMPLE_POINTS.forEach(function (point) {
        var x = box.left + box.width * point[0];
        var y = box.top + box.height * point[1];
        if (x <= 0 || y <= 0 || x >= page.width || y >= page.height) return;
        points++;
        var stack = stackAt(page.doc, x, y);
        var own = stack.findIndex(function (el) {
          return within(item.el, el);
        });
        // Not in the stack at all: clipped or scrolled away here, not covered.
        if (own < 0) return;
        for (var i = 0; i < own; i++) {
          if (
            !related(stack[i], item.el) &&
            paintsAt(page, stack[i], item.el, x, y, strict)
          ) {
            covered++;
            top = top || stack[i];
            return;
          }
        }
      });
    });
    return top ? { el: top, percent: Math.round((100 * covered) / points) } : null;
  }

  var SAMPLE_POINTS = [
    [0.5, 0.5],
    [0.08, 0.5],
    [0.92, 0.5],
    [0.5, 0.15],
    [0.5, 0.85],
  ];

  /**
   * The box of a target. Of a field, the part text is typed in: a button or an
   * icon in its padding is there on purpose.
   */
  function usedBox(page, el) {
    var box = el.getBoundingClientRect();
    if (!/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return box;
    var style = page.win.getComputedStyle(el);
    var left = px(style.paddingLeft);
    var top = px(style.paddingTop);
    return {
      left: box.left + left,
      top: box.top + top,
      width: Math.max(0, box.width - left - px(style.paddingRight)),
      height: Math.max(0, box.height - top - px(style.paddingBottom)),
    };
  }

  /** Only gradients, each of them faint: a decorative line or a sheen. */
  function seeThrough(page, image) {
    if (/url\(|image-set\(|element\(/.test(image)) return false;
    var colors =
      image.match(/\b(?:rgba?|hsla?|lab|lch|oklab|oklch|color)\([^()]*\)/g) || [];
    return (
      colors.length > 0 &&
      colors.every(function (color) {
        return page.color(color)[3] < 0.5;
      })
    );
  }

  /**
   * Whether an element draws something at a point. A link stretched over a
   * card is on top of the card's text and hides nothing.
   */
  function paintsAt(page, el, under, x, y, strict) {
    var label = el.closest("label");
    if (label && label.contains(under)) return false;
    var opacity = opacityOf(page, el);
    if (opacity < 0.05) return false;
    var style = page.win.getComputedStyle(el);
    if (page.through.has(el)) {
      // Made to be looked through: a texture, a fade at the end of a list, the
      // floating label of a field. Only a solid box hides what is under it.
      if (strict) {
        if (opacity < 0.3) return false;
      } else {
        return (
          !/^(INPUT|TEXTAREA|SELECT)$/.test(under.tagName) &&
          page.color(style.backgroundColor)[3] * opacity >= 0.5 &&
          inBox(el.getBoundingClientRect(), x, y)
        );
      }
    }
    if (PICTURE_TAGS.test(el.tagName)) return true;
    if (inBox(el.getBoundingClientRect(), x, y)) {
      if (style.backgroundImage !== "none" && !seeThrough(page, style.backgroundImage))
        return true;
      if (page.color(style.backgroundColor)[3] > 0.05) return true;
    }
    return textBoxes(el).some(function (box) {
      return inBox(box, x, y);
    });
  }

  /** The dialog, menu, fixed or sticky element an element belongs to. */
  function overlayOf(page, el) {
    for (var n = el; n && n !== page.doc.body; n = parentOf(n)) {
      if (n.matches(OVERLAYS)) return n;
      if (/^(fixed|sticky)$/.test(page.win.getComputedStyle(n).position)) return n;
    }
    return null;
  }

  /** Stars, arrows or bullets that the page itself marks as not worth reading out. */
  function isDecoration(el) {
    return el.closest("[aria-hidden=true]") && !/[\p{L}\p{N}]/u.test(el.textContent);
  }

  /** WCAG 2.2, 1.4.3 Contrast (Minimum). */
  function checkContrast(page, item) {
    var el = item.el;
    if (el.closest("[disabled],[aria-disabled=true]") || isDecoration(el)) return;
    var box = textBoxes(el)[0];
    if (!box) return;
    var colors = colorsAt(page, item, box.left + box.width / 2, box.top + box.height / 2);
    if (!colors) return;
    var size = px(item.style.fontSize);
    var large = size >= 24 || (size >= 18.66 && Number(item.style.fontWeight) >= 700);
    var needed = large ? 3 : 4.5;
    if (colors.undecided) {
      // Only on the element's own page, where a screenshot can be taken.
      if (colors.picture && item.style.textShadow === "none") {
        page.pictures.push({
          el: el,
          color: colors.text,
          needed: needed,
          opacity: item.opacity,
        });
      } else {
        page.undecided++;
      }
      return;
    }
    var ratio = contrast(colors.text, colors.background);
    if (ratio >= needed) return;
    // Rounded down, so 4.49 does not read as "4.5:1, needs 4.5:1".
    report(
      page,
      "contrast",
      "error",
      el,
      floor(ratio) +
        ":1, needs " +
        needed +
        ":1" +
        (item.opacity < 1 ? " (opacity " + round(item.opacity * 100) + "%)" : ""),
    );
  }

  /**
   * The text colour and what is behind it at a point, from the paint order.
   * Undefined when the text is not there (scrolled away inside a box).
   */
  function colorsAt(page, item, x, y) {
    var stack = stackAt(page.doc, x, y);
    var from = stack.findIndex(function (el) {
      return within(item.el, el);
    });
    if (from < 0) return undefined;

    var text = page.color(item.style.webkitTextFillColor || item.style.color);
    // Transparent text is drawn some other way, such as a clipped background.
    if (text[3] === 0) return { undecided: true };

    var faded = item.opacity < 1;
    var inside = [];
    var outside = [];
    for (var i = from; i < stack.length; i++) {
      var style = page.win.getComputedStyle(stack[i]);
      if (style.backgroundImage !== "none" || PICTURE_TAGS.test(stack[i].tagName)) {
        // A video is another picture a moment later.
        return {
          undecided: true,
          // Nor can a background that fades with the text be told from it.
          picture: !/^VIDEO$/.test(stack[i].tagName) && inside.length === 0,
          text: [text[0], text[1], text[2], text[3] * item.opacity],
        };
      }
      var color = page.color(style.backgroundColor);
      if (color[3] === 0) continue;
      // What fades together with the text, apart from what shows through it.
      (faded && opacityOf(page, stack[i]) < 1 ? inside : outside).push(color);
      if (color[3] === 1 && !faded) break;
    }

    var behind = flatten(outside, [255, 255, 255]);
    var background = flatten(inside, behind);
    var drawn = blend(text, background);
    return {
      text: mix(drawn, behind, item.opacity),
      background: mix(background, behind, item.opacity),
    };
  }

  // ---- text over pictures ---------------------------------------------------

  /**
   * Contrast of the texts the paint order could not decide. One screenshot per
   * screen, with those texts transparent, gives the pixels behind them. A
   * picture is rarely even: a text fails when a quarter of what is behind it
   * is too close to its colour, not for one bright spot.
   */
  async function checkPictures(page, capture) {
    var waiting = page.pictures;
    var end = performance.now() + LIMITS.picturesMs;
    for (var step = 0; waiting.length > 0; step++) {
      if (!capture || step >= LIMITS.scrolls || performance.now() > end) break;
      var first = waiting[0];
      if (inPlainView(page, [first]).length === 0) {
        var top = first.el.getBoundingClientRect().top;
        scrollTo(page.win, 0, page.win.scrollY + top - page.height * 0.2);
        await drawn(page);
      }
      var here = inPlainView(page, waiting);
      var later = waiting.filter(function (text) {
        return here.indexOf(text) < 0;
      });
      if (here.indexOf(first) < 0) {
        // Under a fixed element wherever the page is scrolled to.
        page.undecided++;
        waiting = waiting.slice(1);
        continue;
      }
      var motion = freeze(page);
      var shown = here.filter(function (text) {
        // A script may still be fading it in: its background is not there yet.
        return Math.abs(opacityOf(page, text.el) - text.opacity) < 0.05;
      });
      var pixels = null;
      try {
        pixels = await pixelsBehind(page, shown, capture);
        // Before the animations go on: the boxes must be where the picture has them.
        shown.forEach(function (text) {
          if (pixels) checkPixels(page, text, pixels);
        });
      } finally {
        motion.restore();
      }
      if (!pixels) break;
      waiting = later;
      page.undecided += here.length - shown.length;
    }
    page.undecided += waiting.length;
  }

  /** The texts on screen with nothing over them, such as a cookie banner or a fade. */
  function inPlainView(page, texts) {
    var hits = hitEverything(page);
    try {
      return texts.filter(function (text) {
        var box = text.el.getBoundingClientRect();
        return (
          box.top >= 0 &&
          box.bottom <= page.height &&
          box.left >= 0 &&
          !coverOf(page, { el: text.el, hasText: true, target: false }, true)
        );
      });
    } finally {
      hits.restore();
    }
  }

  /** The viewport without the given texts, as a function that reads a box of it. */
  async function pixelsBehind(page, texts, capture) {
    var styles = texts.map(function (text) {
      return text.el.getAttribute("style");
    });
    var url = null;
    try {
      texts.forEach(function (text) {
        text.el.style.setProperty("transition", "none", "important");
        text.el.style.setProperty("-webkit-text-fill-color", "transparent", "important");
      });
      url = await capture();
    } finally {
      texts.forEach(function (text, i) {
        if (styles[i] === null) text.el.removeAttribute("style");
        else text.el.setAttribute("style", styles[i]);
      });
    }
    if (!url) return null;
    var image = new Image();
    image.src = url;
    await image.decode();
    var canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    var context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    // The runner may show the app smaller than its viewport.
    var scale = image.naturalWidth / page.win.innerWidth;
    return function (box) {
      var x = Math.max(0, Math.round(box.left * scale));
      var y = Math.max(0, Math.round(box.top * scale));
      var width = Math.min(canvas.width - x, Math.round(box.width * scale));
      var height = Math.min(canvas.height - y, Math.round(box.height * scale));
      return width > 0 && height > 0
        ? context.getImageData(x, y, width, height).data
        : [];
    };
  }

  function checkPixels(page, text, pixels) {
    var ratios = [];
    textBoxes(text.el).forEach(function (box) {
      var data = pixels(box);
      // Every few pixels is plenty, and a long paragraph has many.
      var stride = 4 * Math.max(1, Math.floor(data.length / 4 / 2000));
      for (var i = 0; i < data.length; i += stride) {
        var behind = [data[i], data[i + 1], data[i + 2]];
        ratios.push(contrast(blend(text.color, behind), behind));
      }
    });
    if (ratios.length === 0) {
      page.undecided++;
      return;
    }
    ratios.sort(function (a, b) {
      return a - b;
    });
    var quarter = ratios[Math.floor(ratios.length / 4)];
    if (quarter >= text.needed) return;
    report(
      page,
      "contrast",
      "error",
      text.el,
      floor(quarter) +
        ":1 or less on a quarter of the picture behind it, needs " +
        text.needed +
        ":1",
    );
  }

  // ---- motion -------------------------------------------------------------

  /**
   * The animations the document timeline drives, those in shadow roots too.
   * Those tied to scrolling keep running as they are, apart from reveals.
   */
  function pageAnimations(page) {
    return allAnimations(page).filter(function (animation) {
      return typeof animation.currentTime === "number";
    });
  }

  /** Animations tied to scrolling that end on something visible: a reveal. */
  function scrollReveals(page) {
    return allAnimations(page).filter(function (animation) {
      if (typeof animation.currentTime === "number") return false;
      var last = animation.effect.getKeyframes().pop();
      return last && last.opacity !== undefined && Number(last.opacity) > 0.5;
    });
  }

  function allAnimations(page) {
    if (!page.doc.getAnimations) return [];
    return page.doc
      .getAnimations()
      .filter(function (animation) {
        return (
          animation.effect &&
          animation.effect.target &&
          animation.currentTime !== null &&
          /^(running|finished)$/.test(animation.playState)
        );
      })
      .slice(0, LIMITS.animations);
  }

  /** Elements that never stop moving, such as a marquee. */
  function endlessTargets(page) {
    var targets = new Set();
    pageAnimations(page).forEach(function (animation) {
      if (!isFinite(endOf(animation))) targets.add(animation.effect.target);
    });
    return targets;
  }

  function endOf(animation) {
    return Number(animation.effect.getComputedTiming().endTime);
  }

  function seek(animations, time) {
    animations.forEach(function (animation) {
      animation.currentTime = Math.min(time, endOf(animation));
    });
  }

  /** What overlaps on the way, though the page is fine once it stops. */
  function checkMotion(page, finite, endless) {
    finite.concat(endless).forEach(function (animation) {
      var properties = {};
      animation.effect.getKeyframes().forEach(function (frame) {
        Object.keys(frame).forEach(function (name) {
          if (LAYOUT_PROPERTY.test(name)) properties[name] = true;
        });
      });
      var names = Object.keys(properties);
      if (names.length === 0) return;
      report(
        page,
        "layout-motion",
        "warning",
        animation.effect.target,
        "animates " +
          names.join(", ") +
          ": the page is laid out again on every frame, use transform",
      );
    });

    var settled = coveredInView(page);
    var end = Math.max.apply(null, finite.map(endOf));
    for (var step = MOTION_STEPS - 1; finite.length > 0 && step >= 0; step--) {
      if (outOfTime(page)) return;
      var time = (end * step) / MOTION_STEPS;
      seek(finite, time);
      reportMotion(
        page,
        settled,
        ", " + Math.round(time) + "ms into " + Math.round(end) + "ms of motion",
      );
    }
    seek(finite, Infinity);

    // One turn of what never ends.
    for (var part = 0; endless.length > 0 && part < MOTION_STEPS; part++) {
      if (outOfTime(page)) return;
      seekTurn(endless, part / MOTION_STEPS);
      reportMotion(page, settled, ", during an animation that never ends");
    }
  }

  /** Moves animations that never end to a part (0 to 1) of their first turn. */
  function seekTurn(animations, part) {
    animations.forEach(function (animation) {
      var timing = animation.effect.getComputedTiming();
      animation.currentTime = timing.delay + Number(timing.duration) * part;
    });
  }

  function reportMotion(page, settled, when) {
    coveredInView(page).forEach(function (cover, el) {
      if (settled.has(el)) return;
      reportCovered(page, { el: el }, cover, "covered-in-motion", "warning", when);
    });
  }

  /** Covered elements on the current screen, dialogs and the like left out. */
  function coveredInView(page) {
    var covered = new Map();
    collect(page).forEach(function (item) {
      if (!item.hasText && !item.target) return;
      if (item.rect.bottom <= 0 || item.rect.top >= page.height) return;
      var cover = coverOf(page, item);
      if (!cover) return;
      var overlay = overlayOf(page, cover.el);
      if (!overlay || overlay === item.overlay) covered.set(item.el, cover);
    });
    return covered;
  }

  // ---- the tree, through open shadow roots ---------------------------------

  function childrenOf(el) {
    if (el.shadowRoot) return Array.from(el.shadowRoot.children);
    if (el.tagName === "SLOT" && el.assignedElements) {
      var assigned = el.assignedElements();
      if (assigned.length > 0) return assigned;
    }
    return Array.from(el.children);
  }

  function parentOf(el) {
    if (el.assignedSlot) return el.assignedSlot;
    if (el.parentElement) return el.parentElement;
    var root = el.getRootNode();
    return root.host || null;
  }

  function within(outer, el) {
    for (var n = el; n; n = parentOf(n)) if (n === outer) return true;
    return false;
  }

  /** What is painted at a point, the top element first, inside shadow roots too. */
  function stackAt(root, x, y) {
    var stack = [];
    root.elementsFromPoint(x, y).forEach(function (el) {
      // A shadow root also answers with the elements around its host.
      if (el.getRootNode() !== root) return;
      if (el.shadowRoot) stack.push.apply(stack, stackAt(el.shadowRoot, x, y));
      stack.push(el);
    });
    return stack;
  }

  // ---- names --------------------------------------------------------------

  /** A selector for the element, as short as the page allows. */
  function selectorOf(el) {
    var root = el.getRootNode();
    var selector = "";
    for (var n = el; n; n = n.parentElement) {
      var short = shortSelector(n);
      selector =
        (short || n.tagName.toLowerCase() + position(n)) +
        (selector ? " > " + selector : "");
      // As short as it can be and still name this element alone.
      if (root.querySelectorAll(selector).length === 1) break;
    }
    return root.host ? selectorOf(root.host) + " >> " + selector : selector;
  }

  /** Another element, named inside a message: with its text when it has no id. */
  function nameOf(el) {
    var text = shortSelector(el) ? "" : labelOf(el);
    return selectorOf(el) + (text ? " " + JSON.stringify(text) : "");
  }

  function shortSelector(el) {
    for (var i = 0; i < TEST_ATTRIBUTES.length; i++) {
      var value = el.getAttribute(TEST_ATTRIBUTES[i]);
      if (value) return "[" + TEST_ATTRIBUTES[i] + "=" + JSON.stringify(value) + "]";
    }
    return el.id ? "#" + CSS.escape(el.id) : "";
  }

  function position(el) {
    var index = 0;
    var count = 0;
    var siblings = el.parentElement || el.getRootNode();
    for (var n = siblings.firstElementChild; n; n = n.nextElementSibling) {
      if (n.tagName !== el.tagName) continue;
      count++;
      if (n === el) index = count;
    }
    return count > 1 ? ":nth-of-type(" + index + ")" : "";
  }

  /** What a person calls the element. Never the value of a field. */
  function labelOf(el) {
    var text =
      el.getAttribute("aria-label") || el.getAttribute("alt") || el.textContent || "";
    text = text.replace(/\s+/g, " ").trim();
    return text.length > LIMITS.text ? text.slice(0, LIMITS.text) + "..." : text;
  }

  // ---- geometry and colour ------------------------------------------------

  function hasOwnText(el) {
    for (var n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3 && n.nodeValue.trim()) return true;
    }
    return false;
  }

  /** The boxes of the element's own lines of text. */
  function textBoxes(el) {
    var boxes = [];
    for (var n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType !== 3 || !n.nodeValue.trim()) continue;
      var range = el.ownerDocument.createRange();
      range.selectNodeContents(n);
      Array.prototype.push.apply(boxes, Array.from(range.getClientRects()));
    }
    return boxes.filter(function (box) {
      return box.width > 1 && box.height > 1;
    });
  }

  function opacityOf(page, el) {
    var opacity = 1;
    for (var n = el; n; n = parentOf(n)) {
      opacity *= Number(page.win.getComputedStyle(n).opacity);
    }
    return opacity;
  }

  function scrollTo(win, x, y) {
    win.scrollTo({ left: x, top: y, behavior: "instant" });
  }

  function related(a, b) {
    return within(a, b) || within(b, a);
  }

  function inBox(box, x, y) {
    return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
  }

  function union(a, b) {
    return {
      width: Math.max(a.right, b.right) - Math.min(a.left, b.left),
      height: Math.max(a.bottom, b.bottom) - Math.min(a.top, b.top),
    };
  }

  function px(value) {
    return parseFloat(value) || 0;
  }

  function floor(value) {
    return Math.floor(value * 100) / 100;
  }

  function round(value) {
    return Math.round(value * 10) / 10;
  }

  /**
   * Any CSS colour as [r, g, b, alpha], read back from one canvas pixel: the
   * browser knows oklch() and color-mix(), this file does not have to.
   */
  function colorReader(doc) {
    var canvas = doc.createElement("canvas");
    canvas.width = canvas.height = 1;
    var context = canvas.getContext("2d", { willReadFrequently: true });
    var known = {};
    return function (color) {
      if (!known[color]) {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        var data = context.getImageData(0, 0, 1, 1).data;
        known[color] = [data[0], data[1], data[2], data[3] / 255];
      }
      return known[color];
    };
  }

  /** Layers, the top one first, over an opaque colour. */
  function flatten(layers, base) {
    return layers.reduceRight(function (below, layer) {
      return blend(layer, below);
    }, base);
  }

  function blend(color, below) {
    return mix(color, below, color[3]);
  }

  function mix(color, below, alpha) {
    return [0, 1, 2].map(function (i) {
      return color[i] * alpha + below[i] * (1 - alpha);
    });
  }

  function contrast(a, b) {
    var x = luminance(a);
    var y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }

  function luminance(color) {
    var linear = color.map(function (value) {
      var v = value / 255;
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  }
})();
