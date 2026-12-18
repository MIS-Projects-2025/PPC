#!/usr/bin/env bash
# ctx.sh - build context for Claude in two passes. Run from the project root.
#
#   ./ctx.sh map [-p] [-R] [dir...]   PASS 1: project map -> clipboard
#       Paths + "refs:" (other project files mentioned) + signatures. No bodies.
#       Default dirs: app resources/js routes
#       -p   also list private methods
#       -R   no "refs:" lines (much smaller map)
#
#   ./ctx.sh get [-n] [name|path ...] PASS 2: full file contents -> clipboard
#       No arguments: reads names from .ctx-targets
#       -n   dry run: list files + token estimate, copy nothing
#
# Optional files in the project root:
#   .ctx-targets   one name or path per line; # comments and "quotes" are fine
#   .ctx-ignore    names to leave out of "refs:" (too generic), one per line
#
# A "name" is a bare file name ("LotService", searched as .php/.js/.jsx/.css),
# a file path, or a folder path. Anything containing a slash is a path.

set -u

PRUNE=( -type d \( -name node_modules -o -name vendor -o -name .git \
                   -o -path ./public/build -o -path ./storage \) -prune -o )
MAP_EXT=( \( -name '*.php' -o -name '*.js' -o -name '*.jsx' \) )
GET_EXT=( \( -name '*.php' -o -name '*.js' -o -name '*.jsx' -o -name '*.css' \) )
PRIV=${PRIV:-0}
NOREFS=${NOREFS:-0}
MAP_FILE=.ctx-map.txt
NAMES_FILE=""

# ---------------------------------------------------------------- clipboard
to_clip() {
  if   command -v clip.exe >/dev/null 2>&1; then iconv -f UTF-8 -t UTF-16LE | clip.exe
  elif command -v pbcopy   >/dev/null 2>&1; then pbcopy
  elif command -v xclip    >/dev/null 2>&1; then xclip -selection clipboard
  else cat; fi
}

# ---------------------------------------------------------------- PASS 1: map
# ONE awk process handles every file (Windows/Git Bash is very slow at starting
# processes, so we never spawn anything per file). For each file it prints:
#   ## path
#   refs: other project files mentioned (word match on the whole text)
#   one-line signatures (multi-line signatures joined by balancing parens)
# stdin: list of files, one per line.  $1 = names file, $2 = PRIV (0/1)
build_map() {
  awk -v namesfile="$1" -v priv="$2" -v norefs="$3" '
    function count(s,   t, o, c) {
      t = s; o = gsub(/\(/, "(", t)
      t = s; c = gsub(/\)/, ")", t)
      return o - c
    }
    function trim(s) { sub(/^[ \t]+/, "", s); return s }
    # a trailing // comment would swallow the rest once lines are joined: keep it as /* */
    function cm(s,   c) {
      if (match(s, /[ \t]+\/\/.*$/)) {
        c = substr(s, RSTART); s = substr(s, 1, RSTART - 1)
        sub(/^[ \t]*\/\/[ \t]*/, "", c)
        return s " /* " c " */"
      }
      return s
    }
    function emit(s) {
      if (mode != "routes") { s = trim(s); sub(/[ \t]*\{[ \t]*$/, "", s) }
      out[++nout] = s
    }
    function setmode(f) {
      if (f ~ /^routes\// || f ~ /\/routes\//) mode = "routes"
      else if (f ~ /\.php$/) mode = "php"
      else mode = "js"
      if (mode == "php") {
        vis = priv ? "(public|protected|private)" : "(public|protected)"
        pat = "^[ \t]*(((abstract|final|readonly) +)*(class|interface|trait|enum) +|((abstract|final) +)?" vis "( +static)? +function +|(" vis " +)?const +[A-Z_]+|function +[A-Za-z_])"
      } else if (mode == "routes") {
        pat = "^[ \t]*Route::"
      } else {
        pat = "^(export |const |let |var |function |async function |class )"
      }
    }
    function process(f,   line, t, n, i, d, self, k, j, tmp, nr, q, p, nx) {
      setmode(f)
      nout = 0; cont = 0; nr = 0; delete refset
      self = f; sub(/.*\//, "", self); sub(/\.[^.]*$/, "", self)
      while ((getline line < f) > 0) {
        gsub(/\r/, "", line)
        # ---- refs
        if (!norefs) {
          t = line; gsub(/[^A-Za-z0-9_]+/, " ", t)
          n = split(t, w, " ")
          for (i = 1; i <= n; i++) if ((w[i] in names) && w[i] != self) refset[w[i]] = 1
          # all-lowercase names (time, format, sync, app...) are ordinary words:
          # only count them when used as an import path ("./time", "../Lib/format.js")
          if (nl && index(line, "/") && (index(line, "\x27") || index(line, "\""))) {
            for (j = 1; j <= nl; j++) {
              q = "/" lowlist[j]; p = index(line, q)
              if (p && lowlist[j] != self) {
                nx = substr(line, p + length(q), 1)
                if (nx == "\x27" || nx == "\"" || substr(line, p + length(q), 4) ~ /^\.(js|php|jsx)/) refset[lowlist[j]] = 1
              }
            }
          }
        }
        # ---- outline
        if (cont) {
          buf = buf " " cm(trim(line))
          depth += count(line); cn++
          # JS wrappers like memo(function X({ ... }) { never balance until the end
          # of the component, so also stop at the line that closes the signature
          if (depth <= 0 || cn >= 40 || (mode == "js" && line ~ /\)[ \t]*(=>)?[ \t]*[\{\(]?[ \t]*$/)) { emit(buf); cont = 0 }
          continue
        }
        if (line ~ pat) {
          d = count(line)
          # open "(" and no ")" yet -> signature continues on next lines, unless
          # the line is already complete ") {" or (JS only) an arrow function
          if (mode != "routes" && d > 0 \
              && (mode == "php" || line !~ /=>/) \
              && line !~ /\)[ \t]*(:[^{]*)?\{[ \t]*$/) {
            buf = cm(trim(line)); depth = d; cont = 1; cn = 1; continue
          }
          emit(line)
        }
      }
      close(f)
      if (cont) { emit(buf); cont = 0 }
      print "## " f
      for (k in refset) rl[++nr] = k
      for (k = 2; k <= nr; k++) {                    # insertion sort
        tmp = rl[k]
        for (j = k - 1; j >= 1 && rl[j] > tmp; j--) rl[j + 1] = rl[j]
        rl[j + 1] = tmp
      }
      if (nr) { line = rl[1]; for (k = 2; k <= nr; k++) line = line ", " rl[k]; print "refs: " line }
      for (k = 1; k <= nout; k++) print out[k]
    }
    BEGIN {
      while ((getline nm < namesfile) > 0) { if (nm ~ /[A-Z]/) names[nm] = 1; else lowlist[++nl] = nm }
      close(namesfile)
      while ((getline fl < "-") > 0) if (fl != "") process(fl)
    }
  '
}

do_map() {
  local opt OPTIND=1
  while getopts "pR" opt; do
    case $opt in p) PRIV=1 ;; R) NOREFS=1 ;; *) exit 1 ;; esac
  done
  shift $((OPTIND-1))

  local dirs=("$@") d existing=()
  (( ${#dirs[@]} )) || dirs=(app resources/js routes)
  for d in "${dirs[@]}"; do
    if [[ -d $d ]]; then existing+=("$d"); else echo "WARN: no such dir: $d" >&2; fi
  done
  (( ${#existing[@]} )) || { echo "No directories found. Run from the project root." >&2; exit 1; }

  local list names; list=$(mktemp); names=$(mktemp)
  find "${existing[@]}" "${PRUNE[@]}" -type f "${MAP_EXT[@]}" -print | sort > "$list"
  sed -E 's#.*/##; s/\.(php|jsx?)$//' "$list" | grep -E '^[A-Za-z0-9_]{3,}$' | grep '[A-Za-z]' | sort -u > "$names"
  if [[ -f .ctx-ignore ]]; then
    local ign; ign=$(mktemp)
    tr -d '\r' < .ctx-ignore | sed 's/#.*//; s/[[:space:]]*$//; /^$/d' > "$ign"
    grep -vxFf "$ign" "$names" > "$names.2"; mv "$names.2" "$names"
    rm -f "$ign"
  fi

  {
    echo "# PROJECT MAP: paths, refs (other project files mentioned), signatures. No bodies."
    build_map "$names" "$PRIV" "$NOREFS" < "$list"
  } > "$MAP_FILE"
  echo "Scanned $(wc -l < "$list") file(s)" >&2
  rm -f "$list" "$names"

  to_clip < "$MAP_FILE"
  echo "Map: ~$(( $(wc -c < "$MAP_FILE") / 4 )) tokens (also saved to $MAP_FILE)" >&2
}

# ---------------------------------------------------------------- PASS 2: get
# One find for the whole run; each target is then matched against this index.
INDEX=""
build_index() {
  INDEX=$(mktemp)
  find . "${PRUNE[@]}" -type f "${GET_EXT[@]}" -print | sed 's#^\./##' > "$INDEX"
}

# Prints matching files, one per line.
resolve() {
  local raw="$1" t is_path=0
  t="${raw//\\//}"                  # backslashes -> forward slashes
  [[ "$t" == */* ]] && is_path=1
  t="${t#./}"; t="${t%/}"
  if (( is_path )); then
    if   [[ -f $t ]]; then printf '%s\n' "$t"
    elif [[ -d $t ]]; then awk -v p="$t/" 'index($0, p) == 1' "$INDEX"
    fi
  else
    awk -F/ -v n="$t" '{ b = $NF; if (b == n || b == n ".php" || b == n ".js" || b == n ".jsx" || b == n ".css") print }' "$INDEX"
  fi
}

do_get() {
  local dry=0 opt OPTIND=1
  while getopts "n" opt; do
    case $opt in n) dry=1 ;; *) exit 1 ;; esac
  done
  shift $((OPTIND-1))

  local targets=("$@") line
  if (( ${#targets[@]} == 0 )); then
    [[ -f .ctx-targets ]] || { echo "No names given and no .ctx-targets file." >&2; exit 1; }
    while IFS= read -r line; do
      line=${line//$'\r'/}; line=${line%%#*}; line=${line//\"/}; line=${line//\'/}
      line="${line#"${line%%[![:space:]]*}"}"; line="${line%"${line##*[![:space:]]}"}"
      [[ -z $line || $line == "targets=(" || $line == ")" ]] && continue
      targets+=("$line")
    done < .ctx-targets
  fi
  (( ${#targets[@]} )) || { echo "No targets." >&2; exit 1; }

  build_index
  local files=() f t found
  declare -A seen
  for t in "${targets[@]}"; do
    found=0
    while IFS= read -r f; do
      found=1
      [[ -n ${seen[$f]:-} ]] && continue
      seen[$f]=1; files+=("$f")
    done < <(resolve "$t")
    (( found )) || echo "WARN: nothing matched: $t" >&2
  done
  rm -f "$INDEX"
  (( ${#files[@]} )) || { echo "No files found." >&2; exit 1; }

  local total=0 tok sz
  while read -r sz f; do
    [[ $f == total ]] && continue
    tok=$((sz / 4)); total=$((total + tok))
    (( dry )) && printf '%7d tok  %s\n' "$tok" "$f" >&2
  done < <(wc -c "${files[@]}")
  if (( dry )); then echo "TOTAL ~$total tokens, ${#files[@]} file(s)" >&2; return; fi

  {
    for f in "${files[@]}"; do
      echo "## FILE: $f"
      echo '```'
      cat "$f"
      [[ -n "$(tail -c1 "$f")" ]] && echo     # file had no trailing newline
      echo '```'
      echo
    done
  } | to_clip
  echo "Copied ${#files[@]} file(s), ~$total tokens" >&2
}

# ---------------------------------------------------------------- dispatch
cmd=${1:-help}; shift 2>/dev/null || true
case $cmd in
  map) do_map "$@" ;;
  get) do_get "$@" ;;
  *)   sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//' ;;
esac