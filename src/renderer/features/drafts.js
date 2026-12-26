'use strict';

/*
 * Unsent composer text per conversation, kept in localStorage so switching
 * threads or restarting never loses what was typed.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.drafts = function ({ $, S, autoresize, clampEffort, preferredEffortForModel, renderAttachments, renderQuotes, renderModelPill, updateComposerState }) {
    // ---- Drafts ---------------------------------------------------------------
    /*
     * Every conversation keeps its own composer text, so switching away does not
     * carry a half-written message into the wrong thread and switching back brings
     * it out again. The key is the thread id; a conversation that does not exist
     * yet keys on its project, which is what the user is actually "in" until the
     * first message is sent. Nothing is shown in the UI — the text just returns.
     *
     * localStorage rather than memory: switching the interface language reloads
     * the window, and losing a draft to a language toggle would be indefensible.
     */
    const DRAFT_KEY = 'cocode:drafts';
    const DRAFT_LIMIT = 60;
    const DRAFT_MAX_CHARS = 20000;
    // A draft can stage a handful of pictures; anything beyond that is a mistake
    // (a whole folder drop) and would blow the localStorage quota for every draft.
    const DRAFT_MAX_FILES = 8;
    // Keep the same limit as the composer. Older drafts are untrusted input and
    // may have been written while another build used a different cap.
    const DRAFT_MAX_QUOTES = 8;
    const DRAFT_MAX_ANNOTATIONS = 8;
    let drafts = (() => {
      try {
        const raw = JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}');
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        // Older builds stored a bare string per conversation; upgrade in place so a
        // draft written before this release still comes back.
        for (const [key, value] of Object.entries(raw)) {
          if (typeof value === 'string') raw[key] = { text: value, files: [] };
        }
        return raw;
      } catch (_) {
        return {};
      }
    })();
    let draftTimer = 0;

    function draftKey() {
      return S.activeThreadId ? `t:${S.activeThreadId}` : `n:${S.activeProjectId || 'none'}`;
    }

    function persistDrafts() {
      clearTimeout(draftTimer);
      draftTimer = setTimeout(() => {
        // Insertion order is oldest first; a stale draft is worth less than the
        // one being typed right now.
        const keys = Object.keys(drafts);
        for (const key of keys.slice(0, Math.max(0, keys.length - DRAFT_LIMIT))) delete drafts[key];
        try {
          localStorage.setItem(DRAFT_KEY, JSON.stringify(drafts));
        } catch (_) {
          /* quota: keep the in-memory copy and move on */
        }
      }, 250);
    }

    /**
     * Remember what is in the composer for the conversation it belongs to.
     *
     * Never deletes: this runs when switching away, and at boot the composer is
     * legitimately empty before the conversation is known — treating that as
     * "the draft is gone" wiped the stored text on every reload.
     */
    function draftQuotes() {
      return (S.quotes || [])
        .filter((q) => typeof q?.text === 'string' && q.text.trim())
        .map(({ text, file }) => file ? { text, file } : text)
        .slice(0, DRAFT_MAX_QUOTES);
    }

    /** Box annotations survive a thread switch or a reload, like quotes do. */
    function draftAnnotations() {
      return (S.annotations || [])
        .filter((a) => a && a.note && a.imagePath)
        .map((a) => ({ id: a.id, file: a.file, note: a.note, imagePath: a.imagePath, rect: a.rect, pad: a.pad, panelOrigin: a.panelOrigin, loc: a.loc, pins: a.pins }))
        .slice(0, DRAFT_MAX_ANNOTATIONS);
    }

    function saveDraft() {
      const text = $('prompt').value;
      // Attachments belong to the draft as much as the text does. They used to be
      // global state, so a picture staged in one conversation silently travelled
      // into the next one — the opposite of what the text did.
      const files = S.attachments.slice(0, DRAFT_MAX_FILES);
      const quotes = draftQuotes();
      const annotations = draftAnnotations();
      if (!text.trim() && !files.length && !quotes.length && !annotations.length) return;
      if (text.length > DRAFT_MAX_CHARS) return;
      drafts[draftKey()] = { text, files, quotes, annotations };
      const model = S.settings && S.settings.model;
      const effort = S.settings && S.settings.reasoningEffort;
      if (model) drafts[draftKey()].model = model;
      if (effort) drafts[draftKey()].effort = effort;
      persistDrafts();
    }

    /** Mirror the textarea: only a real edit can empty a draft. */
    function syncDraft() {
      const key = draftKey();
      const text = $('prompt').value;
      const files = S.attachments.slice(0, DRAFT_MAX_FILES);
      const quotes = draftQuotes();
      const annotations = draftAnnotations();
      if ((text.trim() || files.length || quotes.length || annotations.length) && text.length <= DRAFT_MAX_CHARS) {
        drafts[key] = { text, files, quotes, annotations };
        const model = S.settings && S.settings.model;
        const effort = S.settings && S.settings.reasoningEffort;
        if (model) drafts[key].model = model;
        if (effort) drafts[key].effort = effort;
      } else delete drafts[key];
      persistDrafts();
    }

    /** Put the conversation's own text and attachments back. */
    function restoreDraft() {
      const ta = $('prompt');
      const draft = drafts[draftKey()];
      ta.value = (draft && draft.text) || '';
      S.attachments = (draft && Array.isArray(draft.files) ? draft.files : []).slice();
      const savedQuotes = draft && Array.isArray(draft.quotes) ? draft.quotes : [];
      S.quotes = savedQuotes
        .filter((q) => typeof q === 'string' ? q.trim() : typeof q?.text === 'string' && q.text.trim())
        .slice(0, DRAFT_MAX_QUOTES)
        .map((q, index) => ({ id: `q_draft_${Date.now()}_${index}`, ...(typeof q === 'string' ? { text: q } : { text: q.text, file: q.file }) }));
      const savedAnnotations = draft && Array.isArray(draft.annotations) ? draft.annotations : [];
      S.annotations = savedAnnotations
        .filter((a) => a && typeof a.note === 'string' && a.note.trim() && typeof a.imagePath === 'string')
        .slice(0, DRAFT_MAX_ANNOTATIONS)
        .map((a, index) => ({
          id: a.id || `a_draft_${Date.now()}_${index}`,
          file: typeof a.file === 'string' ? a.file : '',
          note: a.note,
          imagePath: a.imagePath,
          rect: a.rect && typeof a.rect === 'object' ? a.rect : null,
          pad: Number.isFinite(Number(a.pad)) ? Number(a.pad) : 14,
          panelOrigin: a.panelOrigin && typeof a.panelOrigin === 'object' ? a.panelOrigin : null,
          loc: a.loc && typeof a.loc === 'object' ? a.loc : null
        }));
      // Folder-ness is not recoverable from the path alone on Windows, so keep the
      // remembered set for paths that survive and let attachPaths re-add new ones.
      S.attachmentDirs = new Set([...S.attachmentDirs || []].filter((p) => S.attachments.includes(p)));
      renderAttachments();
      renderQuotes();
      if (window.App && typeof window.App.renderAnnotations === 'function') window.App.renderAnnotations();
      autoresize();
      // Returning to a new conversation draft must restore the model the user chose
      // for this draft, instead of staying with the old conversation's model.
      if (!S.activeThreadId) {
        let wantModel = (draft && draft.model) || null;
        let wantEffort = (draft && draft.effort) || null;
        if (!wantModel) {
          try { wantModel = localStorage.getItem('cocode:new-thread-model'); } catch (_) {}
        }
        if (!wantEffort) {
          try { wantEffort = localStorage.getItem('cocode:new-thread-effort'); } catch (_) {}
        }
        const targetModel = wantModel || S.settings.model;
        if (!wantEffort && targetModel) {
          wantEffort = preferredEffortForModel(targetModel);
        }
        const target = S.models.find((x) => x.id === targetModel);
        if (wantEffort && target && target.efforts && target.efforts.length) {
          wantEffort = clampEffort(target.efforts, wantEffort, target.defaultEffort);
        }
        let changed = false;
        if (wantModel && wantModel !== S.settings.model) {
          S.settings.model = wantModel;
          changed = true;
        }
        if (wantEffort && wantEffort !== S.settings.reasoningEffort) {
          S.settings.reasoningEffort = wantEffort;
          changed = true;
        }
        if (changed) renderModelPill();
      }
      updateComposerState();
    }

    return { drafts, draftKey, persistDrafts, restoreDraft, saveDraft, syncDraft };
  };
})();
