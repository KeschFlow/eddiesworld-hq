(function () {
  "use strict";

  var api = "https://eddie-ede.keschflow.workers.dev/api/ede";
  var consentVersion = "ede-waitlist-2026-12-05-v1";
  var firebaseApiKey = "AIzaSyC0olKESyTP0rXUlnjGstLlGN50I1m_O2A";
  var params = new URLSearchParams(window.location.search);
  var emailLink = params.get("mode") === "signIn" && params.get("oobCode");
  var action = params.get("ede_action") === "unsubscribe" ? "unsubscribe" : "confirm";
  var pendingId = params.get("ede_pending") || "";
  if (emailLink) window.history.replaceState({}, "", "/ede/");

  function setStatus(id, message) {
    var status = document.getElementById(id);
    if (status) status.textContent = message;
  }

  async function post(path, body) {
    var response = await fetch(api + path, {
      method: "POST",
      headers: {"Content-Type":"application/json"},
      credentials: "omit",
      cache: "no-store",
      body: JSON.stringify(body)
    });
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok) throw new Error(data.message || "Der Vorgang ist fehlgeschlagen.");
    return data;
  }

  async function firebaseSignIn(email, oobCode) {
    var response = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithEmailLink?key=" + encodeURIComponent(firebaseApiKey), {
      method: "POST",
      headers: {"Content-Type":"application/json"},
      cache: "no-store",
      body: JSON.stringify({email: email, oobCode: oobCode})
    });
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok || !data.idToken) throw new Error("Der Link ist ungültig oder abgelaufen. Fordere bitte einen neuen an.");
    return data.idToken;
  }

  function selectedValues(form, name) {
    return Array.prototype.map.call(form.querySelectorAll("input[name='" + name + "']:checked"), function (input) {
      return input.value;
    });
  }

  function sendAnalytics(eventName) {
    if (window.__eddieGa4Loaded === true && typeof window.gtag === "function") {
      window.gtag("event", eventName, {page_path: window.location.pathname});
    }
  }

  function setupSurvey() {
    var form = document.getElementById("ede-survey");
    var wish = document.getElementById("product-wish");
    var count = document.getElementById("wish-count");
    var submissionId = crypto.randomUUID();
    if (wish && count) wish.addEventListener("input", function () { count.textContent = String(wish.value.length); });
    if (!form) return;
    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      var button = form.querySelector("button[type='submit']");
      button.disabled = true;
      setStatus("survey-status", "Wird anonym abgesendet …");
      try {
        var productInterest = form.querySelector("input[name='productInterest']:checked");
        var willingnessToPay = form.querySelector("input[name='willingnessToPay']:checked");
        await post("/surveys", {
          submissionId: submissionId,
          honeypot: form.elements.honeypot.value,
          answers: {
            productInterest: productInterest.value,
            willingnessToPay: willingnessToPay.value,
            concerns: selectedValues(form, "concerns"),
            features: selectedValues(form, "features"),
            productWish: wish.value
          }
        });
        setStatus("survey-status", "Danke. Deine Antworten wurden anonym gespeichert.");
        sendAnalytics("ede_survey_submitted");
        form.reset();
        submissionId = crypto.randomUUID();
        if (count) count.textContent = "0";
      } catch (error) {
        setStatus("survey-status", error.message || "Die Antworten konnten gerade nicht gespeichert werden.");
      } finally {
        button.disabled = false;
      }
    });
  }

  function setupWaitlist() {
    var form = document.getElementById("ede-waitlist");
    var emailInput = document.getElementById("waitlist-email");
    var consent = document.getElementById("waitlist-consent");
    var submit = document.getElementById("waitlist-submit");
    var unsubscribe = document.getElementById("waitlist-unsubscribe");
    if (!form) return;

    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      submit.disabled = true;
      try {
        if (emailLink) {
          setStatus("waitlist-status", action === "unsubscribe" ? "Anmeldung wird gelöscht …" : "E-Mail-Adresse wird bestätigt …");
          var idToken = await firebaseSignIn(emailInput.value.trim(), params.get("oobCode"));
          if (action === "unsubscribe") {
            await post("/waitlist/unsubscribe", {idToken: idToken});
            setStatus("waitlist-status", "Deine Early-Access-Anmeldung wurde gelöscht.");
            form.hidden = true;
            if (unsubscribe) unsubscribe.hidden = true;
          } else {
            if (!pendingId) throw new Error("Der Bestätigungslink enthält keine Anmeldekennung. Fordere bitte einen neuen an.");
            await post("/waitlist/confirm", {pendingId: pendingId, idToken: idToken});
            setStatus("waitlist-status", "Bestätigt. Du bist auf der Early-Access-Liste und kannst dich jederzeit abmelden.");
            if (consent) consent.closest("label").hidden = true;
            if (submit) submit.hidden = true;
            if (unsubscribe) unsubscribe.hidden = false;
            sendAnalytics("ede_waitlist_confirmed");
          }
          emailLink = false;
        } else {
          if (!consent.checked) throw new Error("Bitte bestätige zuerst, dass du Early-Access-E-Mails erhalten möchtest.");
          setStatus("waitlist-status", "Bestätigungslink wird angefordert …");
          await post("/waitlist/begin", {
            email: emailInput.value.trim(),
            consent: true,
            consentVersion: consentVersion,
            honeypot: form.elements.honeypot.value
          });
          setStatus("waitlist-status", "Wenn die Adresse verwendet werden kann, wurde ein Bestätigungslink versendet. Die Anmeldung ist erst nach dem Klick abgeschlossen.");
          form.reset();
        }
      } catch (error) {
        setStatus("waitlist-status", error.message || "Der Vorgang konnte gerade nicht abgeschlossen werden.");
      } finally {
        submit.disabled = false;
      }
    });

    if (unsubscribe) unsubscribe.addEventListener("click", async function () {
      var email = emailInput.value.trim();
      if (!email) {
        emailInput.focus();
        setStatus("waitlist-status", "Trage zuerst deine E-Mail-Adresse ein. Wir senden einen Link zum Löschen an diese Adresse.");
        return;
      }
      unsubscribe.disabled = true;
      try {
        var result = await post("/waitlist/unsubscribe-link", {email: email, honeypot: ""});
        setStatus("waitlist-status", result.message);
      } catch (error) {
        setStatus("waitlist-status", error.message || "Der Link konnte gerade nicht versendet werden.");
      } finally {
        unsubscribe.disabled = false;
      }
    });

    if (emailLink) {
      if (consent) {
        consent.required = false;
        consent.closest("label").hidden = true;
      }
      if (submit) submit.textContent = action === "unsubscribe" ? "Anmeldung löschen" : "E-Mail-Adresse bestätigen";
      setStatus("waitlist-status", "Gib die E-Mail-Adresse ein, an die dieser Link gesendet wurde.");
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    setupSurvey();
    setupWaitlist();
  }, {once:true});
})();
