'use strict';

/*
 * The window's copies of three DSH slots that live in its own chrome:
 *
 *   sidebar.panellist            a plugin's entry above the conversation list
 *   sidebar.session.row.leading  a 16px marker before a conversation's title
 *   plugins.detail.actions       a button on the plugin's settings card
 *
 * The components run in the sandboxed stage (src/plugin-stage/stage.js), which
 * renders them off-screen and posts a sanitised HTML snapshot
 * (plugin-stage.js). This module only places that copy: it never executes
 * plugin code, so a broken plugin cannot take the sidebar down with it.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.pluginSlots = function ({ $, h, navItems, leadingFor, headerItems, dockItems, openPanel }) {
    /** Sidebar entries, newest set wins. */
    function renderNav() {
      const box = $('plugin-nav');
      if (!box) return;
      const items = navItems();
      box.replaceChildren(...items.map((it) => h('button.nav-item', {
        type: 'button',
        title: it.label,
        onclick: () => openPanel(it.dir)
      }, h('span.plugin-nav-icon', { html: it.html }), h('span.plugin-nav-label', { text: it.label }))));
      box.hidden = !items.length;
    }

    /** Conversation-row markers, matched by thread id. */
    function refreshLeading() {
      for (const row of document.querySelectorAll('.thread-row[data-drag-id]')) {
        const id = row.getAttribute('data-drag-id');
        const items = leadingFor(id);
        const signature = items.map((x) => `${x.dir}:${x.html.length}:${x.html.slice(0, 32)}`).join('|');
        if (row.dataset.pluginLead === signature) continue;
        row.dataset.pluginLead = signature;
        for (const el of row.querySelectorAll('.thread-leading')) el.remove();
        const frag = document.createDocumentFragment();
        for (const item of items) frag.appendChild(h('span.thread-leading', { html: item.html, 'data-plugin': item.dir }));
        row.insertBefore(frag, row.firstChild);
      }
    }

    /** Buttons a plugin adds to the conversation header (DSH's header utilities). */
    function renderHeader() {
      const box = $('plugin-header');
      if (!box) return;
      const items = headerItems();
      // The container is also the anchor a plug-in may mount into; never hide it.
      box.replaceChildren(...items.map((it) => h('span.plugin-header-item', { html: it.html, 'data-plugin': it.dir })));
    }

    /** A plugin's dock under the composer (DSH's conversation.input.dock). */
    function renderDock() {
      const box = $('plugin-composer-dock');
      if (!box) return;
      const items = dockItems();
      // The container is also the anchor a plug-in may mount into; never hide it.
      box.replaceChildren(...items.map((it) => h('div.plugin-composer-item', { html: it.html, 'data-plugin': it.dir })));
    }

    /** One marker, for a row app.js is building right now. */
    function leadingNodes(id) {
      return leadingFor(id).map((item) => h('span.thread-leading', { html: item.html, 'data-plugin': item.dir }));
    }

    return { renderNav, refreshLeading, leadingNodes, renderHeader, renderDock };
  };
})();
