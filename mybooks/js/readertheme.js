/**
 * readertheme.js
 * Runs in the reader page's <head>, before anything is drawn: puts the saved
 * reading theme (Light or Dark, from the settings reader.js keeps) on <html>
 * and sets theme-color to the page's background. iPhone Safari takes its
 * bar colour from the page as it is first drawn, so the theme has to be in
 * place before then; reader.js (a module) runs only afterwards.
 *
 * Loaded after style.css, so the page's background is known here.
 */
(function applySavedReaderTheme() {
  let theme = 'light';
  try {
    const saved = JSON.parse(localStorage.getItem('mybooks_reader_settings'));
    if (saved && saved.theme === 'dark') theme = 'dark';
  } catch (e) { /* storage blocked or unreadable: the default theme */ }
  const root = document.documentElement;
  root.classList.toggle('theme-dark', theme === 'dark');
  root.classList.toggle('theme-light', theme === 'light');
  const barColour = document.querySelector('meta[name="theme-color"]');
  if (barColour) barColour.setAttribute('content', getComputedStyle(root).backgroundColor);
}());
