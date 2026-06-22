// ==UserScript==
// @name         Text URL to Clickable Link
// @namespace    https://github.com/username/tm-url-linkifier
// @version      3.0.3
// @description  Permanently convert plain-text URLs into clickable links, with site exclusion support
// @author       Claude
// @match        *://*/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_notification
// @run-at       document-end
// ==/UserScript==

(function () {
    'use strict';

    // ──────────────────────────────────────
    // Configuration
    // ──────────────────────────────────────
    var CONFIG = {
        openInNewTab: true,
        linkStyle: {
            color: '#1a73e8',
            textDecoration: 'underline',
            cursor: 'pointer',
        },
        // Skip text nodes longer than this (code payloads, inline JSON, etc.)
        maxTextLength: 5000,
        // MutationObserver debounce (ms)
        observerDebounceMs: 150,
        // Max depth for DOM ancestry checks — stop early in deeply nested pages
        maxAncestorDepth: 25,
        // Idle callback timeout — fires even if page is never fully idle
        idleTimeoutMs: 3000,
        // Batch size for idle-callback processing
        idleBatchSize: 200,
        // Extra viewport margin (px) — treat elements within this distance as "visible"
        viewportMarginPx: 500,
    };

    // URL pattern source — string form, never a shared /g regex
    var URL_PATTERN_SRC = 'https?://[^\\s<>"\'\\]]+';

    // Trailing punctuation to strip from matched URLs
    var TRAILING_CHARS = new Set('.,;:!?)]}'.split(''));

    // ──────────────────────────────────────
    // Tag / attribute exclusion sets
    // ──────────────────────────────────────
    var SKIP_TAGS = new Set([
        'SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT', 'SELECT',
        'NOSCRIPT', 'IFRAME', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO',
        'OBJECT', 'EMBED', 'TEMPLATE',
        'CODE', 'PRE',      // code blocks / inline code
        'KBD', 'SAMP',      // keyboard / sample output — code-adjacent
    ]);

    // CSS class / attribute patterns for markdown / code editors
    // Checked on the text node's ancestor chain — if any ancestor matches one
    // of these selectors the node is rejected.
    var EDITOR_SELECTORS = [
        '.CodeMirror',
        '.monaco-editor',
        '.cm-editor',
        '.cm-content',
        '.ProseMirror',
        '.ProseMirror-editor',
        '.ql-editor',           // Quill WYSIWYG
        '.ace_editor',          // Ace editor
        '.cke_editable',        // CKEditor edit area
        '[data-mode]',          // Common code-editor attribute
        '[contenteditable="true"]',
        '[contenteditable=""]',
        // NOTE: .markdown-body (GitHub) is intentionally NOT excluded —
        // it's rendered read-only content where users want URL linkification.
    ];

    // Pre-compile editor selectors into a single test function
    // Uses matches/call from each ancestor element (fast, native)
    function matchesEditorSelector(el) {
        for (var i = 0; i < EDITOR_SELECTORS.length; i++) {
            try {
                if (el.matches(EDITOR_SELECTORS[i])) return true;
            } catch (_) {
                // Invalid selector string — skip silently
            }
        }
        return false;
    }

    // ──────────────────────────────────────
    // State
    // ──────────────────────────────────────
    var isEnabled = true;
    var excludedDomains = [];
    var observer = null;
    var observerDebounceTimer = null;
    var idleCallbackId = null;

    // ──────────────────────────────────────
    // Settings persistence
    // ──────────────────────────────────────
    function loadSettings() {
        try {
            excludedDomains = JSON.parse(GM_getValue('excludedDomains', '[]'));
        } catch (e) {
            excludedDomains = [];
        }
    }

    function saveSettings() {
        GM_setValue('excludedDomains', JSON.stringify(excludedDomains));
    }

    // ──────────────────────────────────────
    // Exclusion
    // ──────────────────────────────────────
    function isCurrentSiteExcluded() {
        var host = (window.location.hostname || '').replace(/^www\./, '').toLowerCase();
        return excludedDomains.some(function (d) {
            var nd = d.replace(/^www\./, '').toLowerCase();
            return host === nd || host.endsWith('.' + nd);
        });
    }

    // ──────────────────────────────────────
    // DOM helpers — depth-bounded
    // ──────────────────────────────────────

    /**
     * Walk up at most maxAncestorDepth levels from textNode.
     * Returns the element at that depth, or the body if hit first.
     * Used as a shared traversal — avoids duplicate walks from multiple check functions.
     */
    function walkAncestors(textNode, maxDepth) {
        var depth = maxDepth || CONFIG.maxAncestorDepth;
        var cur = textNode.parentElement;
        var results = []; // collected ancestors for reuse
        for (var i = 0; i < depth && cur; i++) {
            results.push(cur);
            cur = cur.parentElement;
        }
        return results;
    }

    function isInsideAnchor(textNode) {
        var ancestors = walkAncestors(textNode);
        for (var i = 0; i < ancestors.length; i++) {
            if (ancestors[i].tagName === 'A') return true;
        }
        return false;
    }

    function isEditable(textNode) {
        // contenteditable OR inside an input-like element
        var ancestors = walkAncestors(textNode);
        for (var i = 0; i < ancestors.length; i++) {
            var el = ancestors[i];
            if (el.isContentEditable) return true;
            // role="textbox" / role="searchbox" — common in editors and search fields
            var role = el.getAttribute('role');
            if (role === 'textbox' || role === 'searchbox') return true;
        }
        return false;
    }

    function isInsideTmWrapper(textNode) {
        var cur = textNode.parentElement;
        for (var i = 0; i < 3 && cur; i++) {
            if (cur.dataset && cur.dataset.tmWrapper === 'true') return true;
            cur = cur.parentElement;
        }
        return false;
    }

    function hasSkipTagAncestor(textNode) {
        var ancestors = walkAncestors(textNode);
        for (var i = 0; i < ancestors.length; i++) {
            if (SKIP_TAGS.has(ancestors[i].tagName)) return true;
        }
        return false;
    }

    /**
     * Check whether any ancestor matches an editor selector
     * (CodeMirror, Monaco, ProseMirror, Quill, etc.)
     */
    function isInsideEditor(textNode) {
        var ancestors = walkAncestors(textNode);
        for (var i = 0; i < ancestors.length; i++) {
            if (matchesEditorSelector(ancestors[i])) return true;
        }
        return false;
    }

    /**
     * Given a text node, find the nearest block-level ancestor and check
     * whether it is in or near the viewport.
     */
    function getBlockAncestor(textNode) {
        var ancestors = walkAncestors(textNode);
        // Return the first ancestor with display:block / display:flex / display:grid
        // or fall back to the deepest ancestor
        for (var i = 0; i < ancestors.length; i++) {
            var el = ancestors[i];
            var tag = el.tagName;
            // Common block-level tags
            if (tag === 'P' || tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' ||
                tag === 'LI' || tag === 'TD' || tag === 'TH' || tag === 'BLOCKQUOTE' ||
                tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4' || tag === 'H5' || tag === 'H6' ||
                tag === 'HEADER' || tag === 'FOOTER' || tag === 'MAIN' || tag === 'ASIDE' ||
                tag === 'UL' || tag === 'OL' || tag === 'DL' || tag === 'TABLE') {
                return el;
            }
        }
        return ancestors.length > 0 ? ancestors[0] : textNode.parentElement;
    }

    function isInViewport(el) {
        if (!el || !el.getBoundingClientRect) return false;
        var rect = el.getBoundingClientRect();
        var m = CONFIG.viewportMarginPx;
        return (
            rect.bottom >= -m &&
            rect.top <= (window.innerHeight || document.documentElement.clientHeight) + m &&
            rect.right >= -m &&
            rect.left <= (window.innerWidth || document.documentElement.clientWidth) + m
        );
    }

    // ──────────────────────────────────────
    // URL helpers
    // ──────────────────────────────────────
    function textContainsUrl(s) {
        return (new RegExp(URL_PATTERN_SRC, 'i')).test(s);
    }

    function cleanUrl(raw) {
        var url = raw;
        var trailing = '';
        while (url.length > 0) {
            var last = url[url.length - 1];
            if (!TRAILING_CHARS.has(last)) break;
            if (last === ')' || last === ']' || last === '}') {
                var opener = { ')': '(', ']': '[', '}': '{' }[last];
                if (url.slice(0, -1).indexOf(opener) !== -1) break;
            }
            trailing = last + trailing;
            url = url.slice(0, -1);
        }
        return { url: url, trailing: trailing };
    }

    function createLinkElement(url) {
        var a = document.createElement('a');
        a.href = url;
        a.textContent = url;
        if (CONFIG.openInNewTab) {
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
        }
        Object.assign(a.style, CONFIG.linkStyle);
        a.dataset.tmLink = 'true';
        return a;
    }

    // ──────────────────────────────────────
    // Text node → linkified wrapper
    // ──────────────────────────────────────
    function buildLinkWrapper(textNode) {
        var text = textNode.textContent;

        if (text.length > CONFIG.maxTextLength) return null;
        if (!textContainsUrl(text)) return null;

        var re = new RegExp(URL_PATTERN_SRC, 'gi');
        var fragment = document.createDocumentFragment();
        var lastIndex = 0;
        var match;
        var foundAny = false;

        while ((match = re.exec(text)) !== null) {
            foundAny = true;
            if (match.index > lastIndex) {
                fragment.appendChild(
                    document.createTextNode(text.substring(lastIndex, match.index))
                );
            }

            var cleaned = cleanUrl(match[0]);
            fragment.appendChild(createLinkElement(cleaned.url));

            if (cleaned.trailing) {
                fragment.appendChild(document.createTextNode(cleaned.trailing));
            }

            lastIndex = re.lastIndex;
        }

        if (!foundAny) return null;

        if (lastIndex < text.length) {
            fragment.appendChild(document.createTextNode(text.substring(lastIndex)));
        }

        var wrapper = document.createElement('span');
        wrapper.dataset.tmWrapper = 'true';
        wrapper.appendChild(fragment);
        return wrapper;
    }

    // ──────────────────────────────────────
    // Single text node accept/reject filter
    // (shared by both processTree and processTreeIdle)
    // ──────────────────────────────────────
    function acceptNodeFilter(node) {
        var t = node.textContent;

        // Quick rejects — cheapest first
        if (!t) return false;
        if (t.length > CONFIG.maxTextLength) return false;
        if (t.charCodeAt(0) <= 32 && !t.trim()) return false;

        // URL must exist somewhere in the text
        if (!textContainsUrl(t)) return false;

        // DOM hierarchy checks
        if (isInsideAnchor(node)) return false;
        if (isInsideTmWrapper(node)) return false;
        if (isEditable(node)) return false;
        if (isInsideEditor(node)) return false;
        if (hasSkipTagAncestor(node)) return false;

        return true;
    }

    /**
     * Process a single text node — replace with linkified wrapper if URLs present.
     * Returns true if a replacement happened.
     */
    function processTextNode(textNode) {
        var wrapper = buildLinkWrapper(textNode);
        if (!wrapper) return false;
        var parent = textNode.parentNode;
        if (!parent) return false;
        parent.replaceChild(wrapper, textNode);
        return true;
    }

    /**
     * Run a TreeWalker over root, collecting text nodes accepted by acceptNodeFilter
     * and splitting them into viewport and off-screen lists.
     */
    function scanTree(root) {
        if (!root) return { viewportNodes: [], offscreenNodes: [] };

        var viewportNodes = [];
        var offscreenNodes = [];

        var walker = document.createTreeWalker(
            root,
            NodeFilter.SHOW_TEXT
        );
        var node;
        while ((node = walker.nextNode())) {
            if (!acceptNodeFilter(node)) continue;

            var block = getBlockAncestor(node);
            if (block && isInViewport(block)) {
                viewportNodes.push(node);
            } else {
                offscreenNodes.push(node);
            }
        }

        return { viewportNodes: viewportNodes, offscreenNodes: offscreenNodes };
    }

    /**
     * Process a list of text nodes, replacing each with linkified wrappers.
     */
    function processNodeList(nodes) {
        nodes.forEach(function (textNode) {
            processTextNode(textNode);
        });
    }

    /**
     * Sync, full TreeWalker over root — with acceptNode filter inline.
     * Used for MutationObserver batches (small subtrees).
     */
    function processTree(root) {
        if (!root) return;

        var walker = document.createTreeWalker(
            root,
            NodeFilter.SHOW_TEXT,
            {
                acceptNode: function (node) {
                    return acceptNodeFilter(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
                }
            }
        );

        var candidates = [];
        var node;
        while ((node = walker.nextNode())) {
            candidates.push(node);
        }

        processNodeList(candidates);
    }

    // ──────────────────────────────────────
    // Non-blocking idle-callback scanning
    // ──────────────────────────────────────

    /**
     * Process an array of text nodes in idle slices.
     * Each slice processes up to idleBatchSize nodes, then yields.
     */
    function processNodesIdle(nodes, onDone) {
        var index = 0;

        function runSlice() {
            var endIndex = Math.min(index + CONFIG.idleBatchSize, nodes.length);
            for (var i = index; i < endIndex; i++) {
                // Re-check filter — DOM may have changed since scan
                if (acceptNodeFilter(nodes[i])) {
                    processTextNode(nodes[i]);
                }
            }
            index = endIndex;

            if (index >= nodes.length) {
                if (onDone) onDone();
                return;
            }

            idleCallbackId = requestIdleCallback(runSlice, { timeout: CONFIG.idleTimeoutMs });
        }

        idleCallbackId = requestIdleCallback(runSlice, { timeout: CONFIG.idleTimeoutMs });
    }

    /**
     * Two-phase init scan:
     * 1. Sync: process viewport-visible text nodes immediately
     * 2. Idle: process remaining off-screen nodes in idle slices
     */
    function scanAndProcess() {
        if (typeof requestIdleCallback !== 'function') {
            // Fallback: one sync pass over everything
            processTree(document.body);
            return;
        }

        var result = scanTree(document.body);

        // Phase 1 — viewport nodes sync (user sees these right away)
        processNodeList(result.viewportNodes);

        console.log(
            '[URL Linkifier] Phase 1 done: ' + result.viewportNodes.length +
            ' viewport nodes. ' + result.offscreenNodes.length +
            ' off-screen nodes queued for idle processing.'
        );

        // Phase 2 — off-screen nodes via idle callback
        if (result.offscreenNodes.length > 0) {
            processNodesIdle(result.offscreenNodes, function () {
                console.log('[URL Linkifier] Phase 2 done — all off-screen nodes processed.');
            });
        }
    }

    // ──────────────────────────────────────
    // MutationObserver
    // ──────────────────────────────────────
    function startObserver() {
        if (observer) return;

        observer = new MutationObserver(function (mutations) {
            clearTimeout(observerDebounceTimer);
            observerDebounceTimer = setTimeout(function () {
                if (!isEnabled) return;

                var addedSet = new Set();
                mutations.forEach(function (m) {
                    m.addedNodes.forEach(function (added) {
                        if (added.nodeType !== Node.ELEMENT_NODE) return;

                        var redun = false;
                        var cur = added.parentElement;
                        while (cur) {
                            if (addedSet.has(cur)) { redun = true; break; }
                            cur = cur.parentElement;
                        }
                        if (redun) return;

                        addedSet.forEach(function (ex) {
                            if (added.contains(ex)) addedSet.delete(ex);
                        });
                        addedSet.add(added);
                    });
                });

                addedSet.forEach(function (el) {
                    if (el.tagName === 'A') return;
                    if (SKIP_TAGS.has(el.tagName)) return;
                    if (el.dataset && el.dataset.tmWrapper === 'true') return;
                    // Sync processing is fine — MutationObserver batches are tiny
                    processTree(el);
                });
            }, CONFIG.observerDebounceMs);
        });

        observer.observe(document.body, {
            childList: true,
            subtree: true,
        });
    }

    function stopObserver() {
        if (observer) {
            observer.disconnect();
            observer = null;
        }
    }

    // ──────────────────────────────────────
    // Tampermonkey menu commands
    // ──────────────────────────────────────
    function registerMenuCommands() {
        if (typeof GM_registerMenuCommand !== 'function') return;

        GM_registerMenuCommand('[URL Linkifier] Toggle On/Off', function () {
            isEnabled = !isEnabled;
            if (isEnabled) {
                startObserver();
                // Re-scan page
                if (typeof requestIdleCallback === 'function') {
                    scanAndProcess();
                } else {
                    processTree(document.body);
                }
            } else {
                stopObserver();
            }
            if (typeof GM_notification === 'function') {
                GM_notification({
                    text: 'URL Linkifier: ' + (isEnabled ? 'ON' : 'OFF'),
                    timeout: 2000,
                });
            }
        });

        GM_registerMenuCommand('[URL Linkifier] Exclude This Site', function () {
            var hostname = window.location.hostname.replace(/^www\./, '');
            if (excludedDomains.indexOf(hostname) === -1) {
                excludedDomains.push(hostname);
                saveSettings();
                if (typeof GM_notification === 'function') {
                    GM_notification({
                        text: 'Excluded: ' + hostname + ' — reload to apply',
                        timeout: 3000,
                    });
                }
            } else {
                if (typeof GM_notification === 'function') {
                    GM_notification({
                        text: hostname + ' is already excluded',
                        timeout: 2000,
                    });
                }
            }
        });

        GM_registerMenuCommand('[URL Linkifier] Remove Site Exclusion', function () {
            var hostname = window.location.hostname.replace(/^www\./, '');
            var idx = excludedDomains.indexOf(hostname);
            if (idx !== -1) {
                excludedDomains.splice(idx, 1);
                saveSettings();
                if (typeof GM_notification === 'function') {
                    GM_notification({
                        text: 'Removed exclusion: ' + hostname + ' — reload to apply',
                        timeout: 3000,
                    });
                }
            } else {
                if (typeof GM_notification === 'function') {
                    GM_notification({
                        text: hostname + ' is not in the exclusion list',
                        timeout: 2000,
                    });
                }
            }
        });

        GM_registerMenuCommand('[URL Linkifier] Manage All Exclusions', function () {
            var input = prompt(
                'Excluded domains — one per line:\n\nReload affected pages after editing.',
                excludedDomains.join('\n')
            );
            if (input !== null) {
                excludedDomains = input
                    .split('\n')
                    .map(function (d) { return d.trim().replace(/^www\./, '').toLowerCase(); })
                    .filter(function (d) { return d.length > 0; });
                saveSettings();
                if (typeof GM_notification === 'function') {
                    GM_notification({
                        text: 'Exclusions saved: ' + excludedDomains.length + ' site(s)',
                        timeout: 2500,
                    });
                }
            }
        });
    }

    // ──────────────────────────────────────
    // Init
    // ──────────────────────────────────────
    function init() {
        loadSettings();

        if (isCurrentSiteExcluded()) {
            console.log('[URL Linkifier] Skipped — current site is excluded:', window.location.hostname);
            return;
        }

        registerMenuCommands();

        // Two-phase scan: viewport sync, off-screen idle
        if (typeof requestIdleCallback === 'function') {
            scanAndProcess();
        } else {
            processTree(document.body);
        }

        // Watch for dynamically inserted content
        startObserver();

        console.log('[URL Linkifier] v3.0.3 Active');
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
