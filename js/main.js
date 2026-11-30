(() => {
  "use strict";

  const THEME_KEY = "peilige-theme";
  const SVG_NS = "http://www.w3.org/2000/svg";
  const LOGO_ANIM_DURATION_MS = 4300;
  const CAROUSEL_AUTOPLAY_MS = 5000;

  const ICON_SHAPES = {
    search: [
      ["circle", { cx: "11", cy: "11", r: "7" }],
      ["path", { d: "M21 21l-4.35-4.35" }],
    ],
    courses: [
      ["rect", { x: "3", y: "4", width: "18", height: "18", rx: "2" }],
      ["path", { d: "M16 2v4M8 2v4M3 10h18M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01" }],
    ],
    laundry: [
      ["rect", { x: "4", y: "2", width: "16", height: "20", rx: "2" }],
      ["path", { d: "M4 7h16M8 4.5h.01M11 4.5h.01" }],
      ["circle", { cx: "12", cy: "14", r: "4.5" }],
      ["path", { d: "M9.5 14c1.2-1 2.8 1 5 0" }],
    ],
    event: [
      ["path", { d: "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" }],
      ["path", { d: "M19 3v3M17.5 4.5h3M5 17v2.5M3.75 18.25h2.5" }],
    ],
  };

  const sites = Array.isArray(window.PEILIGE_SITES) ? window.PEILIGE_SITES : [];
  const events = Array.isArray(window.PEILIGE_EVENTS) ? window.PEILIGE_EVENTS : [];

  const brandLogoBtn = document.getElementById("brand-logo-btn");
  const themeToggle = document.getElementById("theme-toggle");
  const eventsSection = document.getElementById("events-section");
  const eventCarousel = document.getElementById("event-carousel");
  const eventList = document.getElementById("event-list");
  const eventDots = document.getElementById("event-dots");
  const siteGrid = document.getElementById("site-grid");

  const focusModal = document.getElementById("focus-modal");
  const focusBackdrop = document.getElementById("focus-backdrop");
  const focusCard = document.getElementById("focus-card");
  const focusIcon = document.getElementById("focus-icon");
  const focusName = document.getElementById("focus-name");
  const focusRole = document.getElementById("focus-role");
  const focusClose = document.getElementById("focus-close");
  const focusMeta = document.getElementById("focus-meta");
  const focusDesc = document.getElementById("focus-desc");
  const focusList = document.getElementById("focus-list");
  const focusCta = document.getElementById("focus-cta");
  const focusCtaText = document.getElementById("focus-cta-text");
  const focusHost = document.getElementById("focus-host");

  const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");
  const eventCards = [];
  const eventDotButtons = [];
  let activeEventIndex = 0;
  let lastTrigger = null;
  let logoAnimTimer = null;
  let autoplayTimer = null;
  let autoplayRemainingMs = CAROUSEL_AUTOPLAY_MS;
  let autoplayStartedAt = 0;
  let isCarouselHovered = false;
  let isCarouselDragging = false;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function createIcon(name) {
    const shapes = Object.hasOwn(ICON_SHAPES, name) ? ICON_SHAPES[name] : ICON_SHAPES.search;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    for (const [tag, attrs] of shapes) {
      const shape = document.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attrs)) {
        shape.setAttribute(key, value);
      }
      svg.appendChild(shape);
    }
    return svg;
  }

  function safeUrl(raw) {
    if (typeof raw !== "string" || !raw.trim()) return null;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "https:" ? parsed : null;
    } catch {
      return null;
    }
  }

  function getEffectiveTheme() {
    const explicit = document.documentElement.dataset.theme;
    if (explicit === "light" || explicit === "dark") {
      return explicit;
    }
    return darkMedia.matches ? "dark" : "light";
  }

  function syncThemeToggleLabel() {
    const label = getEffectiveTheme() === "dark" ? "切换到浅色模式" : "切换到深色模式";
    themeToggle.setAttribute("aria-label", label);
    themeToggle.setAttribute("title", label);
  }

  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark") {
      document.documentElement.dataset.theme = saved;
    }
    syncThemeToggleLabel();

    themeToggle.addEventListener("click", () => {
      const next = getEffectiveTheme() === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      localStorage.setItem(THEME_KEY, next);
      syncThemeToggleLabel();
    });

    darkMedia.addEventListener("change", () => {
      if (!document.documentElement.dataset.theme) {
        syncThemeToggleLabel();
      }
    });
  }

  function initBrandLogo() {
    if (!brandLogoBtn) return;
    brandLogoBtn.addEventListener("click", () => {
      if (logoAnimTimer !== null) {
        clearTimeout(logoAnimTimer);
      }
      brandLogoBtn.classList.remove("is-playing");
      void brandLogoBtn.offsetWidth;
      brandLogoBtn.classList.add("is-playing");
      logoAnimTimer = setTimeout(() => {
        brandLogoBtn.classList.remove("is-playing");
        logoAnimTimer = null;
      }, LOGO_ANIM_DURATION_MS);
    });
  }

  function getEventPosition(index, activeIndex, total) {
    if (index === activeIndex) return "active";
    if (total === 2) {
      return activeIndex === 0 ? "next" : "prev";
    }
    const diff = (index - activeIndex + total) % total;
    if (diff === 1) return "next";
    if (diff === total - 1) return "prev";
    return diff <= Math.floor(total / 2) ? "far-next" : "far-prev";
  }

  function isAutoplayPaused() {
    return (
      events.length < 2 ||
      !focusModal.hidden ||
      document.hidden ||
      isCarouselHovered ||
      isCarouselDragging
    );
  }

  function stopAutoplayTimer() {
    if (autoplayTimer !== null) {
      clearTimeout(autoplayTimer);
      autoplayTimer = null;
    }
  }

  function syncAutoplayState() {
    if (events.length < 2) {
      stopAutoplayTimer();
      eventsSection.classList.remove("is-paused");
      return;
    }
    if (isAutoplayPaused()) {
      if (autoplayTimer !== null) {
        stopAutoplayTimer();
        autoplayRemainingMs = Math.max(
          50,
          autoplayRemainingMs - (performance.now() - autoplayStartedAt)
        );
      }
      eventsSection.classList.add("is-paused");
    } else {
      eventsSection.classList.remove("is-paused");
      if (autoplayTimer === null) {
        autoplayStartedAt = performance.now();
        autoplayTimer = setTimeout(() => {
          autoplayTimer = null;
          stepEvent(1);
        }, autoplayRemainingMs);
      }
    }
  }

  function resetAutoplay() {
    stopAutoplayTimer();
    autoplayRemainingMs = CAROUSEL_AUTOPLAY_MS;
    autoplayStartedAt = 0;

    eventDotButtons.forEach((dot) => {
      dot.classList.remove("is-progressing");
    });

    if (events.length < 2) {
      eventsSection.classList.remove("is-paused");
      return;
    }

    const activeDot = eventDotButtons[activeEventIndex];
    if (activeDot) {
      void activeDot.offsetWidth;
      activeDot.classList.add("is-progressing");
    }
    syncAutoplayState();
  }

  function syncEventCarousel() {
    const total = events.length;
    eventCards.forEach((card, index) => {
      const pos = getEventPosition(index, activeEventIndex, total);
      card.dataset.pos = pos;
      if (pos === "active") {
        card.tabIndex = 0;
        card.removeAttribute("aria-hidden");
        card.setAttribute("aria-current", "true");
      } else if (pos === "prev" || pos === "next") {
        card.tabIndex = 0;
        card.removeAttribute("aria-hidden");
        card.removeAttribute("aria-current");
      } else {
        card.tabIndex = -1;
        card.setAttribute("aria-hidden", "true");
        card.removeAttribute("aria-current");
      }
    });

    eventDotButtons.forEach((dot, index) => {
      const isActive = index === activeEventIndex;
      dot.classList.toggle("is-active", isActive);
      dot.setAttribute("aria-selected", String(isActive));
    });

    resetAutoplay();
  }

  function setActiveEvent(nextIndex) {
    const total = events.length;
    if (total < 2) return;
    const normalized = ((nextIndex % total) + total) % total;
    if (normalized === activeEventIndex) return;
    activeEventIndex = normalized;
    syncEventCarousel();
  }

  function stepEvent(delta) {
    setActiveEvent(activeEventIndex + delta);
  }

  function createEventCard(item) {
    const button = el("button", "event-card");
    button.type = "button";
    if (item.id) button.dataset.id = item.id;
    if (item.theme) button.dataset.theme = item.theme;

    const iconBox = el("span", "event-card__icon");
    iconBox.setAttribute("aria-hidden", "true");
    iconBox.appendChild(createIcon(item.icon));

    const main = el("span", "event-card__main");
    const top = el("span", "event-card__top");
    if (item.badge) {
      top.appendChild(el("span", "event-card__badge", item.badge));
    }
    top.appendChild(el("span", "event-card__name", item.name));
    main.appendChild(top);

    if (item.meta) {
      main.appendChild(el("span", "event-card__meta", item.meta));
    }
    if (item.summary) {
      main.appendChild(el("span", "event-card__summary", item.summary));
    }

    const action = el("span", "event-card__action", "了解详情 ▸");
    button.append(iconBox, main, action);
    return button;
  }

  function renderEvents() {
    eventList.replaceChildren();
    eventDots.replaceChildren();
    eventCards.length = 0;
    eventDotButtons.length = 0;
    activeEventIndex = 0;

    if (events.length === 0) {
      stopAutoplayTimer();
      eventsSection.classList.remove("is-paused");
      eventsSection.hidden = true;
      eventDots.hidden = true;
      eventCarousel.classList.remove("is-carousel");
      return;
    }

    eventsSection.hidden = false;

    if (events.length === 1) {
      stopAutoplayTimer();
      eventsSection.classList.remove("is-paused");
      eventDots.hidden = true;
      eventCarousel.classList.remove("is-carousel");

      const item = events[0];
      const button = createEventCard(item);
      button.addEventListener("click", () => openModal(item, button));
      eventCards.push(button);
      eventList.appendChild(button);
      return;
    }

    eventCarousel.classList.add("is-carousel");
    eventDots.hidden = false;

    const cardFragment = document.createDocumentFragment();
    const dotFragment = document.createDocumentFragment();

    events.forEach((item, index) => {
      const button = createEventCard(item);
      button.addEventListener("click", () => {
        if (index === activeEventIndex) {
          openModal(item, button);
        } else if (button.dataset.pos === "prev" || button.dataset.pos === "next") {
          setActiveEvent(index);
        }
      });
      eventCards.push(button);
      cardFragment.appendChild(button);

      const dot = el("button", "event-carousel__dot");
      dot.type = "button";
      dot.setAttribute("role", "tab");
      dot.setAttribute("aria-label", `查看第 ${index + 1} 条头条：${item.name || ""}`);
      dot.addEventListener("click", () => setActiveEvent(index));
      eventDotButtons.push(dot);
      dotFragment.appendChild(dot);
    });

    eventList.appendChild(cardFragment);
    eventDots.appendChild(dotFragment);
    syncEventCarousel();
  }

  function bindEventCarousel() {
    let gesture = null;
    let suppressClickUntil = 0;

    eventsSection.addEventListener("mouseenter", () => {
      isCarouselHovered = true;
      syncAutoplayState();
    });

    eventsSection.addEventListener("mouseleave", () => {
      isCarouselHovered = false;
      syncAutoplayState();
    });

    document.addEventListener("visibilitychange", syncAutoplayState);

    function finishGesture(endX, endY) {
      const dx = endX - gesture.x;
      const dy = endY - gesture.y;
      gesture = null;
      isCarouselDragging = false;
      if (Math.abs(dx) >= 36 && Math.abs(dx) > Math.abs(dy)) {
        suppressClickUntil = Date.now() + 300;
        stepEvent(dx < 0 ? 1 : -1);
      } else {
        syncAutoplayState();
      }
    }

    eventList.addEventListener(
      "touchstart",
      (event) => {
        if (events.length < 2 || event.touches.length !== 1) {
          gesture = null;
          isCarouselDragging = false;
          syncAutoplayState();
          return;
        }
        const touch = event.touches[0];
        gesture = { x: touch.clientX, y: touch.clientY, source: "touch" };
        isCarouselDragging = true;
        syncAutoplayState();
      },
      { passive: true }
    );

    eventList.addEventListener(
      "touchend",
      (event) => {
        if (!gesture || gesture.source !== "touch" || event.changedTouches.length === 0) return;
        const touch = event.changedTouches[0];
        finishGesture(touch.clientX, touch.clientY);
      },
      { passive: true }
    );

    eventList.addEventListener(
      "touchcancel",
      () => {
        if (gesture && gesture.source === "touch") {
          gesture = null;
          isCarouselDragging = false;
          syncAutoplayState();
        }
      },
      { passive: true }
    );

    eventList.addEventListener("mousedown", (event) => {
      if (events.length < 2 || event.button !== 0 || Date.now() < suppressClickUntil) return;
      if (gesture && gesture.source === "touch") return;
      gesture = { x: event.clientX, y: event.clientY, source: "mouse" };
      isCarouselDragging = true;
      syncAutoplayState();
    });

    window.addEventListener("mouseup", (event) => {
      if (!gesture || gesture.source !== "mouse") return;
      finishGesture(event.clientX, event.clientY);
    });

    eventList.addEventListener(
      "click",
      (event) => {
        if (Date.now() < suppressClickUntil) {
          suppressClickUntil = 0;
          event.preventDefault();
          event.stopPropagation();
        }
      },
      true
    );
  }

  function renderSites() {
    siteGrid.replaceChildren();

    const fragment = document.createDocumentFragment();
    for (const item of sites) {
      const button = el("button", "app-card");
      button.type = "button";
      if (item.id) button.dataset.id = item.id;
      if (item.theme) button.dataset.theme = item.theme;

      const row = el("span", "app-card__row");
      const iconBox = el("span", "app-card__icon");
      iconBox.setAttribute("aria-hidden", "true");
      iconBox.appendChild(createIcon(item.icon));
      row.appendChild(iconBox);

      if (item.kind) {
        row.appendChild(el("span", "app-card__kind", item.kind));
      }

      const body = el("span", "app-card__body");
      body.appendChild(el("span", "app-card__name", item.name));
      if (item.summary) {
        body.appendChild(el("span", "app-card__summary", item.summary));
      }

      button.append(row, body);
      button.addEventListener("click", () => openModal(item, button));
      fragment.appendChild(button);
    }
    siteGrid.appendChild(fragment);
  }

  function getModalFocusables() {
    return Array.from(
      focusCard.querySelectorAll(
        'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    ).filter((node) => !node.hidden && node.offsetParent !== null);
  }

  function openModal(item, triggerEl) {
    lastTrigger = triggerEl || document.activeElement;

    if (item.theme) {
      focusCard.dataset.theme = item.theme;
    } else {
      delete focusCard.dataset.theme;
    }

    focusIcon.replaceChildren(createIcon(item.icon));
    focusName.textContent = item.name || "";
    focusRole.textContent = item.role || "";

    if (item.meta) {
      focusMeta.textContent = item.meta;
      focusMeta.hidden = false;
    } else {
      focusMeta.textContent = "";
      focusMeta.hidden = true;
    }

    focusDesc.textContent = item.detail || item.summary || "";

    const features = Array.isArray(item.features) ? item.features : [];
    const listFragment = document.createDocumentFragment();
    for (const feature of features) {
      listFragment.appendChild(el("li", "", feature));
    }
    focusList.replaceChildren(listFragment);
    focusList.hidden = features.length === 0;

    const parsed = safeUrl(item.url);
    if (parsed) {
      focusCta.setAttribute("href", parsed.href);
      focusCta.removeAttribute("aria-disabled");
      focusHost.textContent = parsed.host;
    } else {
      focusCta.removeAttribute("href");
      focusCta.setAttribute("aria-disabled", "true");
      focusHost.textContent = "";
    }
    focusCtaText.textContent = item.ctaLabel || `访问 ${item.name}`;

    focusModal.hidden = false;
    document.body.classList.add("modal-open");
    syncAutoplayState();
    focusClose.focus();
  }

  function closeModal() {
    if (focusModal.hidden) return;
    focusModal.hidden = true;
    document.body.classList.remove("modal-open");
    syncAutoplayState();
    if (lastTrigger && typeof lastTrigger.focus === "function") {
      lastTrigger.focus();
    }
    lastTrigger = null;
  }

  function isEditableTarget(target) {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
  }

  function bindModalEvents() {
    focusClose.addEventListener("click", closeModal);
    focusBackdrop.addEventListener("click", closeModal);

    document.addEventListener("keydown", (event) => {
      if (event.isComposing) return;

      if (!focusModal.hidden) {
        if (event.key === "Escape") {
          event.preventDefault();
          closeModal();
          return;
        }
        if (event.key === "Tab") {
          const focusables = getModalFocusables();
          if (focusables.length === 0) {
            event.preventDefault();
            return;
          }
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (event.shiftKey) {
            if (document.activeElement === first || !focusCard.contains(document.activeElement)) {
              event.preventDefault();
              last.focus();
            }
          } else if (
            document.activeElement === last ||
            !focusCard.contains(document.activeElement)
          ) {
            event.preventDefault();
            first.focus();
          }
        }
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey || isEditableTarget(event.target)) {
        return;
      }

      if (
        events.length >= 2 &&
        (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
        eventsSection.contains(document.activeElement)
      ) {
        event.preventDefault();
        const focusedCard = eventList.contains(document.activeElement);
        const focusedDot = eventDots.contains(document.activeElement);
        stepEvent(event.key === "ArrowRight" ? 1 : -1);
        if (focusedCard) {
          eventCards[activeEventIndex].focus({ preventScroll: true });
        } else if (focusedDot) {
          eventDotButtons[activeEventIndex].focus({ preventScroll: true });
        }
      }
    });
  }

  initTheme();
  initBrandLogo();
  renderEvents();
  bindEventCarousel();
  renderSites();
  bindModalEvents();
})();
