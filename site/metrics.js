/**
 * Yandex.Metrika for the landing page, behind an opt-in.
 *
 * Why a separate file and not the snippet Yandex hands out: that snippet loads
 * `mc.yandex.ru/metrika/tag.js` on every visit and sets a cookie before anyone has
 * agreed to anything. This page is the advertisement for a program whose whole
 * point is not talking to the network, so the page itself must not phone home
 * until the visitor says it may.
 *
 * There are three states, and the first one is the default:
 *
 *   1. METRIKA_ID is empty — nothing happens at all. No banner, no request, no
 *      cookie, no third-party host in the network panel. The page behaves exactly
 *      as it did before this file existed, and `node scripts/verify-site.cjs`
 *      proves it by refusing any external load.
 *
 *   2. METRIKA_ID is set and the visitor has not answered yet — the banner asks
 *      once. "Принять"/"Accept" stores the answer and then loads the tag;
 *      "Отклонить"/"Decline" stores that and never asks again. Nothing is loaded
 *      before a click.
 *
 *   3. METRIKA_ID is set and the answer is stored — the tag loads on the next
 *      visit without asking.
 *
 * To turn counting on: get the counter number on metrika.yandex.ru, put it in
 * METRIKA_ID below as a number, and run `node scripts/stamp-assets.cjs`. To turn
 * it off: empty the string and run that again.
 *
 * The counter number is not a secret — it is in the page source of every site that
 * has one — so it belongs in this file rather than in a build step.
 */
(function () {
  'use strict';

  /**
   * Counter number, or '' to keep the page free of third-party requests.
   *
   * 114491353 is the counter for flushot.ink. It is not a secret: the number is in
   * the page source of every site that has one. What matters is that the tag stays
   * behind the consent gate below — a number in the file is not a visit.
   */
  var METRIKA_ID = '114491353';

  var TAG = 'https://mc.yandex.ru/metrika/tag.js';
  var CONSENT_KEY = 'flushot-analytics';
  var CONSENT_YES = 'yes';
  var CONSENT_NO = 'no';

  var LANG = document.documentElement.lang === 'en' ? 'en' : 'ru';

  // The pages that load this file sit at different depths: the root, en/, a search page's
  // own directory, and en/ plus that. A path relative to the page was wrong on most of
  // them — the English home page opened the Russian policy and the search pages had no
  // policy next to them at all. This file is always at the site root, so its own address
  // is the fixed point. Read now, because currentScript is null by the time a click runs.
  var SITE_ROOT = document.currentScript ? document.currentScript.src : new URL('/', location.href).href;

  // The wording is the conventional one on purpose. Two earlier versions were worse:
  // a paragraph explaining the whole policy (262 characters, a third of a phone
  // screen, to ask a question whose answer is two buttons), and then "Count visits?"
  // — a phrase nobody has ever seen on a website, so it made a reader stop and work
  // out what was being asked. "Uses cookies" is what every other site says, which is
  // exactly why it needs no interpretation: it names the mechanism, the buttons name
  // the answer, and the link holds the detail.
  var TEXT = {
    ru: {
      title: 'Сайт использует cookie',
      more: 'Подробнее',
      accept: 'Принять',
      decline: 'Отклонить',
      privacy: 'privacy.html'
    },
    en: {
      title: 'This site uses cookies',
      more: 'Details',
      accept: 'Accept',
      decline: 'Decline',
      privacy: 'en/privacy.html'
    }
  }[LANG];

  var text = TEXT;

  // ------------------------------------------------ storage that may not exist
  // Reading localStorage throws in some privacy modes and in a sandboxed frame,
  // and an exception here would take the rest of this file down with it.
  function readConsent() {
    try {
      return localStorage.getItem(CONSENT_KEY);
    } catch (error) {
      return null;
    }
  }

  function writeConsent(value) {
    try {
      localStorage.setItem(CONSENT_KEY, value);
      return true;
    } catch (error) {
      return false;
    }
  }

  // ------------------------------------------------------------------ the tag
  var loaded = false;

  /**
   * The queue stub, exactly as Yandex's own snippet defines it.
   *
   * `tag.js` does not create `ym`: it reads `window.ym` and drains `ym.a`. The last
   * statement of the served file is `var b = H(a, "ym"); if (b) { … }`, with no path
   * that defines it. So the stub has to exist *before* the tag arrives, and calling
   * `ym(…)` means pushing into a queue that the tag replays once it has loaded.
   *
   * Loading the tag first and calling `ym` from its `load` event — which is what this
   * file did until it was tried against the real tag — leaves `window.ym` undefined
   * forever and the counter never receives its `init`. The tag answers 200, nothing
   * errors, and no data is collected: a silent failure that no request check can see.
   */
  function stub() {
    if (typeof window.ym === 'function') return window.ym;
    window.ym = function () {
      (window.ym.a = window.ym.a || []).push(arguments);
    };
    // The snippet sets this too; the tag uses it as the queue's start time.
    window.ym.l = 1 * new Date();
    return window.ym;
  }

  function loadTag() {
    if (loaded) return;
    if (!METRIKA_ID) return;
    loaded = true;

    var ym = stub();
    ym(Number(METRIKA_ID), 'init', {
      // The click map and the scroll tracking are the two things worth having on a
      // one-page site: they answer "does anyone reach the download buttons".
      clickmap: true,
      trackLinks: true,
      accurateTrackBounce: true,
      webvisor: false
    });

    var script = document.createElement('script');
    script.async = true;
    script.src = TAG;
    script.setAttribute('data-flushot-metrics', 'tag');
    document.head.appendChild(script);
  }

  // --------------------------------------------------------------- the banner
  //
  // One row: the question, the cost in four words, and the two answers. The link to
  // the policy sits inside the sentence so it reads as part of it rather than as a
  // fourth element competing for the same line.
  function banner() {
    var box = document.createElement('div');
    box.className = 'consent';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', text.title);
    box.setAttribute('data-consent', 'banner');

    var line = document.createElement('p');
    line.className = 'consent__text';

    var ask = document.createElement('strong');
    ask.className = 'consent__ask';
    ask.textContent = text.title + '. ';

    var link = document.createElement('a');
    link.className = 'consent__link';
    link.href = new URL(text.privacy, SITE_ROOT).href;
    link.textContent = text.more;

    line.append(ask, link);

    var actions = document.createElement('div');
    actions.className = 'consent__actions';

    var yes = document.createElement('button');
    yes.type = 'button';
    yes.className = 'btn btn--primary btn--sm';
    yes.textContent = text.accept;
    yes.setAttribute('data-consent-accept', '');

    var no = document.createElement('button');
    no.type = 'button';
    no.className = 'btn btn--ghost btn--sm';
    no.textContent = text.decline;
    no.setAttribute('data-consent-decline', '');

    actions.append(yes, no);
    box.append(line, actions);

    function close() {
      if (box.parentNode) box.parentNode.removeChild(box);
    }

    yes.addEventListener('click', function () {
      writeConsent(CONSENT_YES);
      close();
      loadTag();
    });
    no.addEventListener('click', function () {
      writeConsent(CONSENT_NO);
      close();
    });

    document.body.appendChild(box);
    // Focus goes to the refusal, not to the agreement: pressing Enter out of habit
    // should not be the same as agreeing to be tracked.
    no.focus();
  }

  // ------------------------------------------------------------------- start
  function start() {
    // No number, no banner and no request: asking permission for something the
    // page will never do would be worse than saying nothing.
    if (!METRIKA_ID) return;

    var consent = readConsent();
    if (consent === CONSENT_YES) {
      loadTag();
      return;
    }
    if (consent === CONSENT_NO) return;
    banner();
  }

  // Exposed so `scripts/test-metrics.cjs` can drive the three states without
  // guessing at internals, and so a "change my answer" link can clear it later.
  window.flushotMetrics = {
    /** The configured counter, '' when counting is off. */
    id: METRIKA_ID,
    consent: readConsent,
    grant: function () {
      writeConsent(CONSENT_YES);
      loadTag();
    },
    revoke: function () {
      writeConsent(CONSENT_NO);
    },
    forget: function () {
      try {
        localStorage.removeItem(CONSENT_KEY);
      } catch (error) {
        /* nothing to forget */
      }
    },
    load: loadTag,
    loaded: function () {
      return loaded;
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
