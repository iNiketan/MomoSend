/* MomoSend reading theme behaviour. Inlined into generated HTML pages. */

(function () {
  "use strict";

  var doc = document.documentElement;

  /* Theme toggle */

  var themeBtn = document.getElementById("theme-toggle");

  function syncThemeButton() {
    if (!themeBtn) return;
    var dark = doc.dataset.theme === "dark";
    var label = dark ? "Switch to light theme" : "Switch to dark theme";
    themeBtn.setAttribute("aria-label", label);
    themeBtn.setAttribute("title", label);
  }

  syncThemeButton();

  if (themeBtn) {
    themeBtn.addEventListener("click", function () {
      var next = doc.dataset.theme === "dark" ? "light" : "dark";
      doc.dataset.theme = next;
      try {
        localStorage.setItem("momosend-theme", next);
      } catch (e) {
        /* Storage can be blocked; the toggle still works for this page. */
      }
      syncThemeButton();
    });
  }

  /* Reading progress and active table of contents entry */

  var progressFill = document.getElementById("reading-progress-fill");
  var headings = Array.prototype.slice.call(
    document.querySelectorAll(".prose h2[id], .prose h3[id]")
  );
  var tocLinks = Array.prototype.slice.call(document.querySelectorAll(".toc-link[href^='#']"));
  var activeId = null;
  var ticking = false;

  function updateActiveToc() {
    if (!headings.length) return;
    var current = headings[0].id;
    for (var i = 0; i < headings.length; i++) {
      if (headings[i].getBoundingClientRect().top <= 110) {
        current = headings[i].id;
      } else {
        break;
      }
    }
    if (current === activeId) return;
    activeId = current;
    tocLinks.forEach(function (link) {
      var on = link.getAttribute("href") === "#" + current;
      link.classList.toggle("is-active", on);
      if (on) {
        link.setAttribute("aria-current", "location");
      } else {
        link.removeAttribute("aria-current");
      }
    });
  }

  function onScroll() {
    ticking = false;
    if (progressFill) {
      var max = doc.scrollHeight - window.innerHeight;
      var ratio = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
      progressFill.style.transform = "scaleX(" + ratio + ")";
    }
    updateActiveToc();
  }

  function requestScrollUpdate() {
    if (!ticking) {
      ticking = true;
      window.requestAnimationFrame(onScroll);
    }
  }

  window.addEventListener("scroll", requestScrollUpdate, { passive: true });
  window.addEventListener("resize", requestScrollUpdate, { passive: true });

  /* Task checkboxes with saved progress */

  var TASK_KEY = "momosend-progress-v1";
  var stored = {};
  try {
    stored = JSON.parse(localStorage.getItem(TASK_KEY) || "{}") || {};
  } catch (e) {
    stored = {};
  }

  var boxes = Array.prototype.slice.call(
    document.querySelectorAll("input[type='checkbox'][data-task]")
  );

  function saveTasks() {
    try {
      localStorage.setItem(TASK_KEY, JSON.stringify(stored));
    } catch (e) {
      /* Progress still updates on this page. */
    }
  }

  function refreshTasks() {
    var done = 0;
    boxes.forEach(function (box) {
      var on = Boolean(stored[box.dataset.task]);
      box.checked = on;
      var li = box.closest("li");
      if (li) li.classList.toggle("is-done", on);
      if (on) done++;
    });

    var total = boxes.length;
    var trackers = Array.prototype.slice.call(document.querySelectorAll(".tracker"));
    trackers.forEach(function (tracker) {
      tracker.hidden = total === 0;
      var unit = tracker.dataset.unit || "tasks";
      tracker.querySelectorAll(".tracker-count").forEach(function (el) {
        el.textContent = done + " of " + total + " " + unit + " done";
      });
      tracker.querySelectorAll(".tracker-bar-fill").forEach(function (el) {
        el.style.transform = "scaleX(" + (total ? done / total : 0) + ")";
      });
      tracker.querySelectorAll(".tracker-bar").forEach(function (el) {
        el.setAttribute("aria-valuemax", String(total));
        el.setAttribute("aria-valuenow", String(done));
      });
    });
  }

  boxes.forEach(function (box) {
    box.addEventListener("change", function () {
      if (box.checked) {
        stored[box.dataset.task] = true;
      } else {
        delete stored[box.dataset.task];
      }
      saveTasks();
      refreshTasks();
    });
  });

  document.querySelectorAll(".tracker-reset").forEach(function (btn) {
    btn.addEventListener("click", function () {
      stored = {};
      saveTasks();
      refreshTasks();
    });
  });

  refreshTasks();

  /* Close the mobile contents panel after jumping to a section */

  document.querySelectorAll(".mobile-toc a[href^='#']").forEach(function (link) {
    link.addEventListener("click", function () {
      var details = link.closest("details");
      if (details) details.open = false;
    });
  });

  onScroll();
})();
