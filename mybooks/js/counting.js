/**
 * counting.js
 * Sets up GoatCounter's counting script (js/goatcounter/count.js), which runs
 * right after it on every page of mybooks.fyi, the app and the reader.
 *
 * - Counts only on mybooks.fyi and the draft address, so someone's own copy
 *   of My Books sends nothing to this site's counts.
 * - Sends the page's path without its query, the referring address without
 *   its query or #part, and the page's own title as written in its HTML
 *   (the reader later shows the book's title; that is never sent).
 * - Click events aren't counted.
 *
 * The browser tests set `window.goatcounter.allow_local` before this runs,
 * to count on their local address.
 */
(function () {
  var HOSTS = ['mybooks.fyi', 'www.mybooks.fyi', 'draft-mybooks.r2pdk5r2jm.workers.dev'];
  var gc = window.goatcounter = window.goatcounter || {};
  var pageTitle = document.title;
  if (HOSTS.indexOf(location.hostname) === -1 && !gc.allow_local) gc.no_onload = true;
  gc.no_events = true;
  gc.path = function () { return location.pathname; };
  gc.title = function () { return pageTitle; };
  gc.referrer = function (referrer) { return referrer.split(/[?#]/)[0]; };
})();
