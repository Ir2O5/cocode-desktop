'use strict';

/*
 * Motion that belongs to the colour themes:
 *  - which state the flowing colour behind the window is in (星芒 only; themes.css
 *    draws it): on = welcome page, busy = a reply is running, rest = reading;
 *  - the welcome page's exit when the first message is sent (every theme).
 *
 * The state is read from the page instead of hooking the send path: #welcome and
 * #btn-stop already say which of the three the conversation is in.
 */
(function () {
  const features = (window.Features = window.Features || {});
  const LEAVE_MS = 260;

  features.paletteGlow = function ({ $, motionReduced }) {
    const glow = $('palette-glow');
    const welcome = $('welcome');
    const stop = $('btn-stop');
    let leaveTimer = null;

    function sync() {
      if (!welcome.hidden) welcome.classList.remove('leaving');
      glow.dataset.glow = !welcome.hidden ? 'on' : stop.hidden ? 'rest' : 'busy';
    }

    /** Hide the welcome page for the first message. Its state changes at once. */
    function dismissWelcome() {
      const animate = !welcome.hidden && !motionReduced();
      welcome.hidden = true;
      if (!animate) return;
      welcome.classList.add('leaving');
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(() => welcome.classList.remove('leaving'), LEAVE_MS);
    }

    const observer = new MutationObserver(sync);
    for (const el of [welcome, stop]) observer.observe(el, { attributes: true, attributeFilter: ['hidden'] });
    // These full-window screens paint an opaque background and their own
    // glow. Leave the chat moving through both fades and translucent dialogs.
    const screens = ['settings', 'onboarding', 'profile-wizard'].map($).filter(Boolean);
    const updateCover = () => {
      const covered = screens.some(screen => !screen.hidden && !screen.classList.contains('leaving') &&
        getComputedStyle(screen).opacity === '1');
      const root = document.documentElement;
      if (root.hasAttribute('data-chat-covered') === covered) return;
      root.toggleAttribute('data-chat-covered', covered);
      document.dispatchEvent(new Event('cocode:chat-visibility'));
    };
    const covers = new MutationObserver(updateCover);
    for (const screen of screens) {
      covers.observe(screen, { attributes: true, attributeFilter: ['hidden', 'class'] });
      for (const type of ['animationend', 'animationcancel']) screen.addEventListener(type, event => {
        if (event.target === screen && event.animationName === 'fade-in') updateCover();
      });
    }
    updateCover();
    for (const type of ['focus', 'blur']) window.addEventListener(type, () => glow.toggleAttribute('data-idle', type === 'blur'));
    sync();
    return { dismissWelcome };
  };
})();
