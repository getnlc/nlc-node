'use strict';
// check(callSign) for the settings page, without starting anything. The same rules as check() in callsign.py;
// test/callsign.test.cjs holds the two together.
const STOP = ['STOP', 'CANCEL', 'NEVER MIND'];
const ONES = 'ZERO ONE TWO THREE FOUR FIVE SIX SEVEN EIGHT NINE'.split(' ');
const COMMON = new Set(('HEY HI HELLO OK OKAY YES NO STOP CANCEL PLEASE THANKS THANK YOU GOOD MORNING THE A AN AND SO WELL NOW GO COME '
  + 'HERE THERE WHAT WHY WHO HOW COMPUTER PHONE MUSIC HELP OPEN CLOSE START WAIT RIGHT LEFT UP DOWN LOOK LISTEN '
  + 'I IT IS THIS THAT WE THEY ME MY SURE FINE GREAT NEVER MIND').split(' '));

function wordsOf(typed) {
  const text = String(typed ?? '').normalize('NFKD').replace(/\p{M}/gu, '').replace(/\u2019/g, "'")
    .replace(/([a-z])(?=[A-Z])/g, '$1 ').replace(/([A-Z])(?=[A-Z][a-z])/g, '$1 ')
    .replace(/[0-9]/g, (d) => ' ' + ONES[+d] + ' ');
  return (text.toUpperCase().match(/[A-Z']+/g) || []).filter((w) => w.replace(/'/g, ''));
}

function check(typed) {
  const no = (say) => ({ ok: false, say });
  const words = wordsOf(typed), size = words.join('').length;
  if (/\p{L}/u.test(String(typed ?? '')) && !words.length) return no('I can only listen for a name written in the letters A to Z.');
  if (!words.length) return no('Type a name for me to listen for.');
  if (STOP.includes(words.join(' ')) || words[0] === 'STOP' || words[0] === 'CANCEL') return no('That is how you tell me to stop, so I cannot also use it as my name.');
  if (words.every((w) => COMMON.has(w))) return no('People say that all day. Add a name to it, like "Hey OpenSky".');
  if (size < 6 || (words.length === 1 && size < 8)) return no('That is too short to hear reliably. Put "Hey" or "Hello" in front of it.');
  if (words.length > 6 || size > 32) return no('That is too long to say each time. Two or three words work best.');
  return { ok: true };
}

module.exports = { check, wordsOf };
