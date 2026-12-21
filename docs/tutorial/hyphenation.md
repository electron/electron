# Hyphenation

With `hyphens: auto`, Chromium hyphenates words that don't fit on a line. On Windows and Linux it needs a dictionary for the language of the text, and Electron reads these dictionaries from a `hyphen-data` folder next to `resources.pak`. On macOS, Chromium uses the system's hyphenation, so it works without the folder.

## How to add the dictionaries?

Each Electron release has the dictionaries in `hyphen_data.zip`. Extract it into the folder that holds `resources.pak`, so that the files end up like this:

```text
resources.pak
hyphen-data/
  hyph-de-1996.hyb
  hyph-en-us.hyb
  ...
```

Without the folder, text isn't hyphenated. Each file holds the dictionary for one language, so you can leave out the ones your app doesn't need.

## Which language is used?

Chromium takes the language from the `lang` attribute of the text or one of its parents, so the page has to declare it:

```html
<html lang="de">
  <p style="hyphens: auto">Donaudampfschifffahrtsgesellschaft</p>
</html>
```
