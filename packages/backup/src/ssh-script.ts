/**
 * The program that the SSH store starts on the host. It is a loop of the POSIX shell, so the host needs no installed package.
 * It reads one command for each line and gives one answer. The bytes of a put follow their line, and the line has their count.
 *
 * - `read` of a shell takes one byte at a time from a pipe, and `head -c` takes no more than its count. Thus the two can share the input.
 * - A put goes to a file in `.tmp/`. The host reads the file again for its SHA-256, and only the right hash gets the name of the key.
 * - The name of the file in `.tmp/` has the hash and the process of the put. After a cut, the program of the old connection can still
 *   work on the bytes. `same` waits for it, at most `SAME_WAIT_S` seconds, and then tells if the key has the bytes. It waits only for a process
 *   that lives, and only while the file grows or is complete. It does not give `fail`, because the put can replace a file that does not open.
 * - A file with a line end in its name is not a key, so the list leaves it out.
 * - After the answer `fail`, the program stops, because it does not know which bytes of a put it still gets.
 * - The text has no single quote, because the store puts it between single quotes.
 */

/** The first line of the program. The store skips each line before it, for example the text of a login file. */
export const HOST_READY = "backup-host/1";

/** The most seconds that `same` waits for the program of an earlier connection. It is less than the idle time of the store. */
const SAME_WAIT_S = 30;

const SCRIPT = `
r=$1; c=; t=
line="
"
umask 077
unset CDPATH
LC_ALL=C; export LC_ALL
trap "rm -f \\"\\$t\\"; exit 1" HUP INT TERM
fail() { printf "fail %s\\n" "$(printf %s "$1" | tr "\\n\\r" "  " | head -c 400)"; exit 1; }
enter() {
  [ -z "$c" ] || return 0
  if cd -- "$r" 2>/dev/null; then c=1; return 0; fi
  [ ! -e "$r" ] || fail "the folder of the store does not open"
  return 1
}
for x in head sha256sum find sed sleep tr wc; do command -v "$x" >/dev/null || fail "the host has no program $x"; done
if enter; then find ./.tmp -name "*.part" -mtime +0 -exec rm -f {} + 2>/dev/null; fi
echo ${HOST_READY}
while read -r v a b k; do
  case $v in
  put)
    enter || { m=$(mkdir -p -- "$r" 2>&1) || fail "$m"; enter; } || fail "the folder of the store does not open"
    p=./$k; t=./.tmp/$b.$$.part
    m=$( { mkdir -p ./.tmp "\${p%/*}" && head -c "$a" >"$t" && { sync "$t" 2>/dev/null || sync; }; } 2>&1 ) || { rm -f "$t"; fail "$m"; }
    [ ! -d "$p" ] || { rm -f "$t"; fail "$k is a folder"; }
    h=$(sha256sum <"$t"); h=\${h%% *}
    if [ "$h" = "$b" ]; then m=$(mv -f "$t" "$p" 2>&1) || { rm -f "$t"; fail "$m"; }; echo ok; else rm -f "$t"; echo "bad $h"; fi ;;
  same)
    o=; i=0
    while enter && [ "$i" -lt ${SAME_WAIT_S} ]; do
      n=
      for f in ./.tmp/"$b".*.part; do
        q=\${f%.part}; q=\${q##*.}
        if [ -f "$f" ] && kill -0 "$q" 2>/dev/null; then n=$( { wc -c <"$f"; } 2>/dev/null ); fi
      done
      [ -n "$n" ] || break
      [ "$((n))" -eq "$a" ] || [ "$n" != "$o" ] || break
      o=$n; i=$((i + 1)); sleep 1
    done
    h=; if enter && [ -f "./$k" ]; then h=$( { sha256sum <"./$k"; } 2>/dev/null ); fi
    if [ "\${h%% *}" = "$b" ]; then echo ok; else echo none; fi ;;
  get)
    if enter && [ -f "./$a" ]; then
      n=$(wc -c <"./$a") || fail "$a does not open"
      echo "ok $((n))"; head -c "$((n))" "./$a"; echo; echo end
    else echo none; fi ;;
  has) if enter && [ -f "./$a" ]; then echo ok; else echo none; fi ;;
  sum)
    if enter && [ -f "./$a" ]; then h=$(sha256sum <"./$a") && [ -n "$h" ] || fail "$a does not open"; echo "ok \${h%% *}"
    else echo none; fi ;;
  del) if enter && [ -f "./$a" ]; then m=$(rm -f "./$a" 2>&1) || fail "$m"; echo ok; else echo none; fi ;;
  keys)
    if enter && [ -d "./$a" ]; then { find "./$a" -type f ! -path "./.tmp/*" ! -path "*$line*" 2>/dev/null || echo "!"; } | sed "s/^/+/"; fi
    echo ok ;;
  *) fail "the host does not know the command" ;;
  esac
done
`;

/** This function puts a text between single quotes for a POSIX shell. */
const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** This function gives the command line that starts the program on the host, for the folder `root`. */
export function hostCommand(root: string): string {
  return `exec sh -c ${quoted(SCRIPT.trim())} backup-host ${quoted(root)}`;
}
