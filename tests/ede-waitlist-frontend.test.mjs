import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {randomUUID} from "node:crypto";

test('waitlist form can send its honeypot and consent from the actual HTML', async () => {
  const html = readFileSync(new URL('../ede/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../ede/ede.js', import.meta.url), 'utf8');
  const markup = html.match(/<form id="ede-waitlist">([\s\S]*?)<\/form>/)?.[1];
  assert.ok(markup);
  const elements = {};
  for (const [, attributes] of markup.matchAll(/<input\b([^>]*)>/g)) {
    const name = attributes.match(/\bname="([^"]+)"/)?.[1];
    if (name) elements[name] = {value:''};
  }
  let onReady, onSubmit, sent, reset = false;
  const status = {};
  const button = {};
  const nodes = {
    'ede-waitlist': {elements, addEventListener(type, cb) { if (type === 'submit') onSubmit = cb; }, reset() { reset = true; }},
    'waitlist-email': {value:'qa@example.com'},
    'waitlist-consent': {checked:true},
    'waitlist-submit': button,
    'waitlist-status': status,
  };
  runInNewContext(js, {
    URLSearchParams, crypto:{randomUUID}, window:{location:{search:''}},
    document:{getElementById:id=>nodes[id], addEventListener(type, cb) { if (type === 'DOMContentLoaded') onReady = cb; }},
    fetch: async (url, opts) => {
      sent = {url, body:JSON.parse(opts.body)};
      return {ok:true, json:async()=>({})};
    },
  });
  onReady();
  await onSubmit({preventDefault() {}});
  assert.equal(sent?.url, 'https://eddie-ede.keschflow.workers.dev/api/ede/waitlist/begin');
  assert.equal(sent.body.honeypot, '');
  assert.equal(sent.body.consent, true);
  assert.equal(reset, true);
  assert.match(status.textContent, /Bestätigungslink versendet/);
});
