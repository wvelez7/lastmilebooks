// Short pickup request form for the city and estate pages. It replaces the
// button inside <div id="quick-slot" data-page="Menifee page" data-city="Menifee">
// and points the page's other "Schedule" buttons at the form. Without this
// script those buttons still open the full form on the home page.
(function () {
  var slot = document.getElementById("quick-slot");
  if (!slot) return;
  var CITIES = ["Menifee", "Murrieta", "Temecula", "Wildomar", "Lake Elsinore", "French Valley", "Winchester", "Palm Springs", "Other"];
  var BTN_TEXT = "Request my free pickup";

  var css = document.createElement("style");
  css.textContent =
    ".quick{background:#fff;border:1px solid #e8e1d5;border-radius:14px;padding:1.25rem 1.25rem 1rem;margin:0 0 1.25rem;width:100%;max-width:620px;box-shadow:0 6px 20px rgba(26,22,20,.06);scroll-margin-top:80px}" +
    ".quick[hidden],.quick-err[hidden]{display:none}" +
    ".quick h2{font-size:1.5rem;margin:0 0 .25rem}" +
    ".quick-sub{font-size:.95rem;margin:0 0 1rem}" +
    ".quick-grid{display:grid;grid-template-columns:1fr;gap:.75rem}" +
    "@media(min-width:560px){.quick-grid{grid-template-columns:1fr 1fr}}" +
    ".quick label{display:flex;flex-direction:column;gap:.3rem;font-size:.85rem;font-weight:600;color:#3a3228}" +
    ".quick input,.quick select{font:inherit;font-size:1rem;font-weight:400;padding:.65rem .75rem;border:1px solid #d6cdbd;border-radius:8px;background:#fdfbf7;color:#1a1614;width:100%}" +
    ".quick input:focus,.quick select:focus{outline:2px solid #8b5a2b;outline-offset:1px}" +
    ".quick .quick-hp{position:absolute;left:-9999px;width:1px;height:1px;opacity:0}" +
    ".quick-btn{width:100%;margin-top:1rem;padding:.85rem 1.4rem;font-size:1rem}" +
    ".quick-btn[disabled]{opacity:.6;cursor:wait}" +
    ".quick-err{color:#a12d1f;font-size:.9rem;margin:.75rem 0 0}" +
    ".quick-alt{font-size:.85rem;margin:.75rem 0 0;text-align:center}" +
    ".quick-done p{margin:0}";
  document.head.appendChild(css);

  slot.innerHTML =
    '<form class="quick" id="quick" novalidate>' +
    "<h2>Get a free pickup</h2>" +
    '<p class="quick-sub">Leave your number and we\'ll call or text to set a day. Takes 20 seconds.</p>' +
    '<div class="quick-grid">' +
    '<label>Name<input name="fullName" autocomplete="name" required maxlength="100"></label>' +
    '<label>Phone<input name="phone" type="tel" autocomplete="tel" inputmode="tel" required maxlength="30"></label>' +
    '<label>City<select name="city" required><option value="">Choose…</option>' +
    CITIES.map(function (c) { return "<option>" + c + "</option>"; }).join("") +
    "</select></label>" +
    '<label>About how many boxes?<select name="numberOfBoxes" required><option value="">Choose…</option>' +
    "<option>1–2</option><option>3–5</option><option>6–10</option><option>10+</option><option>Not sure</option></select></label>" +
    "</div>" +
    '<input name="website" class="quick-hp" tabindex="-1" autocomplete="off" aria-hidden="true">' +
    '<p class="quick-err" role="alert" hidden></p>' +
    '<button class="btn btn-primary quick-btn" type="submit">' + BTN_TEXT + "</button>" +
    '<p class="quick-alt">Prefer to pick a date yourself? <a href="/?scrollTo=schedule">Use the full form</a></p>' +
    "</form>" +
    '<div class="quick quick-done" hidden><h2>Thanks! We got it.</h2>' +
    "<p>We'll call or text you within one business day to set up your free pickup. Pickups are on Tuesdays and Wednesdays.</p></div>";

  var form = slot.querySelector("form");
  var err = slot.querySelector(".quick-err");
  var done = slot.querySelector(".quick-done");
  var btn = slot.querySelector("button");
  if (slot.dataset.city) form.elements.city.value = slot.dataset.city;

  document.querySelectorAll('a.btn[href="/?scrollTo=schedule"]').forEach(function (a) {
    a.setAttribute("href", "#quick");
  });

  // Where the visitor came from, e.g. "google, Menifee page".
  var params = new URLSearchParams(location.search);
  var from = params.get("utm_source") || (params.get("fbclid") ? "facebook" : params.get("gclid") ? "google" : "");
  var source = ((from ? from.slice(0, 30) + ", " : "") + (slot.dataset.page || "website")).slice(0, 60);

  function fail(msg) {
    err.textContent = msg;
    err.hidden = false;
    btn.disabled = false;
    btn.textContent = BTN_TEXT;
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    err.hidden = true;
    var d = Object.fromEntries(new FormData(form));
    if ((d.fullName || "").trim().length < 2) return fail("Please enter your name.");
    if ((d.phone || "").replace(/\D/g, "").length < 10) return fail("Please enter a phone number we can call or text.");
    if (!d.city) return fail("Please choose your city.");
    if (!d.numberOfBoxes) return fail("About how many boxes? A guess is fine.");
    d.source = source;
    btn.disabled = true;
    btn.textContent = "Sending…";
    fetch("/api/quick-requests", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(d) })
      .then(function (r) {
        if (r.status === 201) {
          form.hidden = true;
          done.hidden = false;
          done.scrollIntoView({ behavior: "smooth", block: "center" });
          if (window.lmbTrackLead) window.lmbTrackLead();
          return;
        }
        if (r.status === 429) return fail("We already have your request. We'll be in touch soon.");
        return r.json().then(function (j) {
          var first = j && j.details && Object.values(j.details)[0];
          fail((first && first[0]) || "Something went wrong. Please try again.");
        });
      })
      .catch(function () {
        fail("Couldn't send. Check your connection and try again.");
      });
  });
})();
