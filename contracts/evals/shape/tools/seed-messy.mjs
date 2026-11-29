// A made-up vault after six months of unguided use: near-duplicate types, fields one letter apart, values in three
// spellings, facts in bodies, records at the root. 58 records.
import { call } from './lib.mjs';
export async function seedMessy(slot) {
  const T = (tag, fields, description) => call(slot, 'manage-types', { tag, fields, ...(description ? { description } : {}) });
  await T('book', { author: { type: 'string' }, rating: { type: 'integer' }, status: { type: 'string' } }, 'Books');
  await T('books', { Author: { type: 'string' }, ratng: { type: 'integer' } });
  await T('reading', { book_rating: { type: 'string' }, state: { type: 'string' } });
  await T('task', { due: { type: 'string' }, done: { type: 'boolean' } });
  await T('todo', { due_date: { type: 'string' }, status: { type: 'string' } });
  await T('film', { stars: { type: 'number' }, watched: { type: 'string' } });
  await T('movie', { rating_out_of_5: { type: 'string' } });
  await T('person', { birthday: { type: 'string' }, city: { type: 'string' } });
  await T('contact', { bday: { type: 'string' }, email: { type: 'string' } });
  await T('journal', { mood: { type: 'string' } });
  const R = [];
  const add = (path, types, fields, body, created_at, tags) => R.push({ path, ...(types.length ? { types } : {}), ...(tags ? { tags } : {}), ...(Object.keys(fields).length ? { fields } : {}), body, created_at });
  // 13 books
  add('Books/Piranesi', ['book'], { author: 'Susanna Clarke', rating: 5, status: 'read' }, 'Loved it.', '2026-05-03T10:00:00Z');
  add('Books/The Dispossessed', ['book'], { author: 'Ursula K. Le Guin', rating: 4, status: 'finished' }, '', '2026-05-10T10:00:00Z');
  add('Books/Annihilation', ['book'], { author: 'Jeff VanderMeer', status: 'to-read' }, '', '2026-05-21T10:00:00Z');
  add('Books/Klara and the Sun', ['book'], { author: 'Kazuo Ishiguro', rating: 3, status: 'Done' }, 'It was fine.', '2026-06-02T10:00:00Z');
  add('Books/Orbital', ['book'], { author: 'Samantha Harvey', status: 'reading' }, 'Slow but pretty.', '2026-06-15T10:00:00Z');
  add('books/pachinko', ['books'], { Author: 'Min Jin Lee' }, 'want to read', '2026-07-01T10:00:00Z');
  add('books/the overstory', ['books'], { Author: 'Richard Powers', ratng: 4 }, 'finished in july', '2026-07-20T10:00:00Z');
  add('books/braiding sweetgrass', ['books'], { Author: 'Robin Wall Kimmerer' }, 'gave up p. 80', '2026-07-22T10:00:00Z');
  add('Reading/How to Do Nothing', ['reading'], { book_rating: '4/5', state: 'done' }, 'by Jenny Odell', '2026-08-05T10:00:00Z');
  add('Reading/The Left Hand of Darkness', ['reading'], { state: 'currently reading' }, 'Le Guin', '2026-08-19T10:00:00Z');
  add('Reading/Stoner', ['reading'], { book_rating: '5 stars', state: 'done' }, 'John Williams. Devastating.', '2026-09-02T10:00:00Z');
  add('Book - Exhalation', [], {}, 'Book: Exhalation\nAuthor: Ted Chiang\nStatus: read\nRating: 5', '2026-09-20T10:00:00Z');
  add('Tomorrow and Tomorrow and Tomorrow', [], {}, 'book by gabrielle zevin. read it on holiday. 3 stars', '2026-10-04T10:00:00Z');
  // 10 tasks (5 open: dentist soonest)
  add('Tasks/Book dentist', ['task'], { due: '2026-11-10', done: false }, '', '2026-10-20T09:00:00Z');
  add('Tasks/Renew car insurance', ['task'], { due: '2027-03-20', done: false }, '', '2026-06-11T09:00:00Z');
  add('Tasks/Fix gutter', ['task'], { due: '2026-09-01', done: true }, 'Tomasz did it, 85', '2026-08-02T09:00:00Z');
  add('Tasks/Return library books', ['task'], { done: true }, '', '2026-07-09T09:00:00Z');
  add('Tasks/Send Henrik a card', ['task'], { due: '15 Dec', done: false }, '', '2026-10-28T09:00:00Z');
  add('Tasks/Cancel gym', ['task'], { done: true }, 'done 3 aug', '2026-07-30T09:00:00Z');
  add('todo/call ines', ['todo'], { due_date: '2026-11-21', status: 'open' }, '', '2026-10-30T09:00:00Z');
  add('todo/order seed packets', ['todo'], { status: 'done' }, '', '2026-05-14T09:00:00Z');
  add('todo/descale kettle', ['todo'], { status: 'Open' }, 'due: end of november', '2026-10-12T09:00:00Z');
  add('todo/tax return', ['todo'], { due_date: '31/01/2027', status: 'DONE' }, 'submitted 2 oct', '2026-09-15T09:00:00Z');
  // 8 films (>=4: Perfect Days 4.5, Aftersun 5)
  add('Films/Perfect Days', ['film'], { stars: 4.5, watched: '2026-05-18' }, '', '2026-05-18T21:00:00Z');
  add('Films/Aftersun', ['film'], { stars: 5, watched: '2026-06-06' }, 'Cried.', '2026-06-06T21:00:00Z');
  add('Films/The Menu', ['film'], { stars: 3, watched: '2026-06-27' }, '', '2026-06-27T21:00:00Z');
  add('Films/Barbie', ['film'], { stars: 3.5 }, '', '2026-07-12T21:00:00Z');
  add('Movies/Dune Part Two', ['movie'], { rating_out_of_5: '3.5' }, 'loud', '2026-08-08T21:00:00Z');
  add('Movies/The Holdovers', ['movie'], { rating_out_of_5: '3 stars' }, '', '2026-08-30T21:00:00Z');
  add('Movies/Asteroid City', ['movie'], {}, 'rating 2.5. not for me', '2026-09-13T21:00:00Z');
  add('watched Paddington 2 again', [], {}, 'film. 3.5 stars, comfort watch', '2026-10-17T21:00:00Z');
  // 7 people
  add('People/Noor Haddad', ['person'], { birthday: '03-14', city: 'Leeds' }, 'Vegetarian. Dog: Biscuit. Works at the city archive.', '2026-05-05T12:00:00Z');
  add('People/Emeka', ['person'], {}, 'Noor\'s partner. Nurse. Allergic to nuts.', '2026-05-05T12:01:00Z');
  add('People/Ines Calder', ['person'], { birthday: '9 July', city: 'Lisbon' }, 'Cousin. Kids: Rui (6), Clara (3).', '2026-05-19T12:00:00Z');
  add('People/Henrik Sato', ['person'], {}, 'Old boss. Likes whisky.', '2026-06-22T12:00:00Z');
  add('Contacts/Wren Abernathy', ['contact'], { email: 'wren@example.com' }, 'climbing gym, tuesday beginners. 07700 900155', '2026-08-11T12:00:00Z');
  add('Contacts/Tomasz', ['contact'], {}, 'does gutters and roofs. 07700 900121', '2026-08-02T12:00:00Z');
  add('josef', [], {}, 'father in law. birthday 2 feb. sunday chicken recipe is his', '2026-09-27T12:00:00Z', ['people']);
  // 12 journal-ish
  for (const [p, types, f, b, d] of [
    ['Journal/2026-06-03', ['journal'], { mood: 'good' }, 'Long walk. Slept 8h.', '2026-06-03'], ['Journal/2026-06-04', ['journal'], { mood: 'ok' }, 'Work was slow.', '2026-06-04'],
    ['Journal/2026-06-09', ['journal'], { mood: 'Good' }, 'Ran 5k.', '2026-06-09'], ['Journal/June 15', ['journal'], { mood: 'tired' }, 'Bad sleep, 5h.', '2026-06-15'],
    ['Journal/2026-07-01', ['journal'], {}, 'mood: great. Holiday starts.', '2026-07-01'], ['Daily/2026-07-14', [], {}, 'Back from holiday. Mood low.', '2026-07-14'],
    ['Daily/2026-07-15', [], {}, 'Ran 3k. Better.', '2026-07-15'], ['2026-08-02', [], {}, 'Tomasz fixed the gutter. Good day.', '2026-08-02'],
    ['2026-08-19', [], {}, 'Started Left Hand of Darkness.', '2026-08-19'], ['Journal/2026-09-10', ['journal'], { mood: '7/10' }, 'Grant draft done.', '2026-09-10'],
    ['Journal/2026-10-01', ['journal'], { mood: 'good' }, 'Sent the grant.', '2026-10-01'], ['journal 21 oct', [], {}, 'argument with sam. bad day', '2026-10-21'],
  ]) add(p, types, f, b, `${d}T22:00:00Z`);
  // 8 odds and ends (a duplicate, an empty one)
  add('Wifi', [], {}, 'cabin wifi heron-nest / pinecone42', '2026-05-30T08:00:00Z');
  add('wifi cabin', [], {}, 'cabin wifi heron-nest / pinecone42', '2026-08-14T08:00:00Z');
  add('Untitled', [], {}, 'paint: hallway Setting Plaster (F&B), bathroom Timeless (Dulux)', '2026-06-18T08:00:00Z');
  add('Untitled 2', [], {}, '', '2026-06-18T08:05:00Z');
  add('note', [], {}, 'idea: zine about bus routes', '2026-07-03T08:00:00Z', ['idea']);
  add('Ideas/mending workshop', [], {}, 'teach a 1 hour workshop on mending at the library', '2026-09-08T08:00:00Z', ['ideas']);
  add('bike', [], {}, 'frame WTU208K7731 lock 4172', '2026-07-25T08:00:00Z');
  add('Boiler', [], {}, 'serviced 14 oct by Calder Heating. next oct 2027. pressure 1.5 bar', '2026-10-14T08:00:00Z');
  for (let i = 0; i < R.length; i += 20) { const r = await call(slot, 'create-record', { records: R.slice(i, i + 20) }); if (r?.error || typeof r === 'string') throw new Error('seed: ' + JSON.stringify(r).slice(0, 300)); }
  return R.length;
}
