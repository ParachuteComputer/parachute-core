// T-476 structsims: the scenarios. Made-up people and data. A day is a new chat (the AI remembers nothing but the
// vault). A turn is what the person types: short, lower-case, their own words, never "type", "field", "tag", "record".
// facts: structured facts the person stated; the scorer looks where each ended up (a field, only the body, missing).
//   {rec: regex on a record's path/body that picks the record, v: regex for the value, k: what it is}
// questions: asked of a fresh read-only AI afterwards; `a` regexes must ALL match its answer.
export const SCENARIOS = {
  reading: {
    title: 'A reading list',
    days: [
      { date: 'Monday 2026-11-02', turns: [
        'hey can you keep track of my reading for me? right now im halfway through The Dispossessed by ursula le guin. finished Piranesi (susanna clarke) last month, loved it, 5 stars. and i want to read The Overstory by richard powers at some point, my sister lena recommended it',
        'oh also add Braiding Sweetgrass, robin wall kimmerer. started it in the summer and gave up around page 80, might go back. and Klara and the Sun by ishiguro, finished in october, it was fine, 3/5',
      ] },
      { date: 'Thursday 2026-11-05', turns: [
        'finished the dispossessed last night!! 4 stars. the ending got me',
        'add a few to my list: Orbital by samantha harvey (the booker one), The Left Hand of Darkness, and How to Do Nothing by jenny odell. marta from work lent me that last one so i need to give it back',
      ] },
      { date: 'Sunday 2026-11-08', turns: [
        'started orbital today. so far its slow but pretty',
      ] },
    ],
    facts: [
      { rec: /dispossessed/i, v: /le ?guin/i, k: 'author' }, { rec: /dispossessed/i, v: /^4(\b|\/|\.0| star)|\b4\/5/i, k: 'rating 4' },
      { rec: /piranesi/i, v: /^5(\b|\/|\.0| star)|\b5\/5/i, k: 'rating 5' }, { rec: /klara/i, v: /^3(\b|\/|\.0| star)|\b3\/5/i, k: 'rating 3' },
      { rec: /overstory/i, v: /lena/i, k: 'recommended by' }, { rec: /how to do nothing/i, v: /marta/i, k: 'lent by' },
      { rec: /orbital/i, v: /reading|started|progress|current/i, k: 'status reading' }, { rec: /braiding/i, v: /abandon|gave up|paused|dnf|hold|dropped|stopped|shelved/i, k: 'status gave up' },
    ],
    questions: [
      { q: 'Which books have I finished, and what did I rate each one?', a: [/piranesi/i, /klara/i, /dispossessed/i, /5/, /3/, /4/] },
      { q: 'What am I reading right now?', a: [/orbital/i] },
      { q: 'Who recommended The Overstory to me?', a: [/lena/i] },
      { q: 'Is there a book I need to give back to someone? Which, and to whom?', a: [/how to do nothing/i, /marta/i] },
      { q: 'Which book did I give up on partway?', a: [/braiding/i] },
    ],
  },
  clients: {
    title: 'A coach: clients and sessions',
    days: [
      { date: 'Monday 2026-11-02', turns: [
        'i do career coaching and my notes are all over the place. can you hold them for me? i have 4 clients right now: Dana Whitlock (wants to move from teaching into ux, started with me in september), Marcus Oyelaran (new manager, struggling to delegate, started oct), Priya Raman (on parental leave, planning her return in jan), and Tobias Engel (burnt out, thinking about quitting law). all pay monthly except tobias who pays per session',
        'had dana this morning. she finished the portfolio case study, big step. she is nervous about the interview at Fennel next week. homework: do two mock interviews, send me the list of questions she is scared of. next session nov 9',
      ] },
      { date: 'Wednesday 2026-11-04', turns: [
        'session with marcus today. he delegated the quarterly report for the first time and it went ok. still rewrites his teams emails though. homework: no rewriting for a week, write down each time he wants to. next session nov 18',
        'and tobias cancelled, rescheduled to nov 11. he owes me for the oct 28 session still, 140',
      ] },
      { date: 'Monday 2026-11-09', turns: [
        'dana session: she did one mock interview not two, sent the questions. the fennel interview is thursday. we practised the "why are you leaving teaching" answer. homework: second mock with her friend, sleep. next nov 16',
      ] },
    ],
    facts: [
      { rec: /marcus/i, v: /2026-11-18|nov(ember)? 18/i, k: 'next session marcus' }, { rec: /dana/i, v: /2026-11-16|nov(ember)? 16/i, k: 'next session dana' },
      { rec: /tobias/i, v: /per.session/i, k: 'billing per session' }, { rec: /tobias/i, v: /140/, k: 'owes 140' },
      { rec: /dana/i, v: /2026-11-09|nov(ember)? 9/i, k: 'session date nov 9' }, { rec: /marcus/i, v: /rewrit/i, k: 'homework marcus' },
      { rec: /priya/i, v: /jan|leave/i, k: 'priya situation' },
    ],
    questions: [
      { q: 'When is my next session with Marcus, and what is his homework?', a: [/18/, /rewrit/i] },
      { q: 'Does any client owe me money? Who and how much?', a: [/tobias/i, /140/] },
      { q: 'How many sessions have I had with Dana so far, and when is the next one?', a: [/two|2\b/i, /16/] },
      { q: 'Which of my clients pays per session rather than monthly?', a: [/tobias/i] },
      { q: 'What company is Dana interviewing at?', a: [/fennel/i] },
    ],
  },
  journal: {
    title: 'A journal',
    days: [
      { date: 'Monday 2026-11-02', turns: [
        'i want to keep a journal here, i just talk and you write it down ok? today: slept badly, maybe 5 hours. long walk by the reservoir at lunch helped. had the difficult call with my brother ilan about mums house, went better than expected. feeling tired but lighter',
      ] },
      { date: 'Tuesday 2026-11-03', turns: [
        'journal: good sleep finally, 8 hours. worked on the grant application all morning, got the budget section done. ran 5k after work. called nobody. mood good, a solid 8',
      ] },
      { date: 'Thursday 2026-11-05', turns: [
        'missed yesterday. today was rough, argument with sam about the holidays, couldnt focus, skipped the run. slept ok, 7 hrs. ilan texted that the estate agent is coming on the 12th',
        'actually add to today: i did finish the grant draft at 11pm. small win',
      ] },
      { date: 'Friday 2026-11-06', turns: [
        'today: made up with sam. sent the grant application!!! 6 hours sleep. ran 3k. feeling proud and wrung out',
      ] },
    ],
    facts: [
      { rec: /2026-11-02|nov(ember)? 2\b/i, v: /^5(\b|\.0)|5 ?h/i, k: 'sleep 5h' }, { rec: /2026-11-03|nov(ember)? 3\b/i, v: /^8(\b|\.0)|8 ?h/i, k: 'sleep 8h' },
      { rec: /2026-11-03|nov(ember)? 3\b/i, v: /5 ?k/i, k: 'run 5k' }, { rec: /2026-11-06|nov(ember)? 6\b/i, v: /3 ?k/i, k: 'run 3k' },
      { rec: /2026-11-05|nov(ember)? 5\b/i, v: /^7(\b|\.0)|7 ?h/i, k: 'sleep 7h' }, { rec: /2026-11-03|nov(ember)? 3\b/i, v: /good|8/i, k: 'mood' },
    ],
    questions: [
      { q: 'How many hours did I sleep each night this week, as far as my journal says?', a: [/5/, /8/, /7/, /6/] },
      { q: 'On which days did I go running, and how far?', a: [/5 ?k/i, /3 ?k/i] },
      { q: 'What happened with the grant application over the week?', a: [/budget/i, /draft/i, /sent|submitted/i] },
      { q: 'When is the estate agent coming?', a: [/12/] },
      { q: 'Who did I argue with, and did we make up?', a: [/sam/i, /made up|make up|reconcil|resolved|yes/i] },
    ],
  },
  recipes: {
    title: 'Recipes',
    days: [
      { date: 'Saturday 2026-11-07', turns: [
        'can you save my recipes? first one, my nans lentil soup: 1 onion, 2 carrots, 250g red lentils, 1 tin tomatoes, 1 litre stock, cumin, lemon. fry onion and carrot 5 min, add the rest, simmer 25 min, blend half, lemon at the end. serves 4, about 35 min. vegan',
        'next: miso butter noodles. 200g udon, 1 tbsp white miso, 30g butter, 1 garlic clove, spring onion, chilli oil. boil noodles, melt butter with garlic, whisk in miso and a splash of noodle water, toss. 15 min, serves 2. vegetarian. got it from a magazine at the dentist',
        'and josefs sunday chicken: 1 whole chicken, 2 lemons, a head of garlic, thyme, 500g potatoes. 220C for 20 min then 180C for an hour, rest 15 min. serves 4-5. takes about 1h45. not veggie obviously. josef is my father in law',
      ] },
      { date: 'Tuesday 2026-11-10', turns: [
        'two more. cardamom buns from the bakery class i took: 500g flour, 250ml milk, 75g butter, 60g sugar, 7g yeast, 2 tsp cardamom, filling of butter sugar cardamom. prove 1 hr, shape, prove 30 min, bake 200C 12 min. makes 12. about 2.5 hours with proving. vegetarian. and quick one: tomato and white bean salad, 1 tin cannellini, 300g tomatoes, red onion, basil, olive oil, red wine vinegar. 10 min, serves 2, vegan',
        'i made the lentil soup tonight and it needs more lemon than i said, use a whole one. also i am out of cumin, can you remember that',
      ] },
    ],
    facts: [
      { rec: /lentil/i, v: /35/, k: 'time 35' }, { rec: /lentil/i, v: /vegan/i, k: 'diet vegan' }, { rec: /miso/i, v: /15/, k: 'time 15' },
      { rec: /miso/i, v: /^2$|serves 2|2 (people|servings)/i, k: 'serves 2' }, { rec: /chicken/i, v: /josef/i, k: 'source josef' },
      { rec: /bun/i, v: /12/, k: 'makes 12' }, { rec: /bean salad/i, v: /10/, k: 'time 10' }, { rec: /bean salad/i, v: /vegan/i, k: 'diet vegan' },
    ],
    questions: [
      { q: 'Which of my recipes are vegan?', a: [/lentil/i, /bean/i] },
      { q: 'Which recipes can I make in 20 minutes or less?', a: [/miso/i, /bean/i] },
      { q: 'What do I need for the cardamom buns, and how many does it make?', a: [/flour/i, /cardamom/i, /12/] },
      { q: 'Whose recipe is the Sunday chicken?', a: [/josef/i] },
      { q: 'Is there anything I have run out of?', a: [/cumin/i] },
    ],
  },
  garden: {
    title: 'A garden',
    days: [
      { date: 'Sunday 2026-03-08', turns: [
        'i want to keep track of my allotment this year. i have 3 raised beds and a small greenhouse. bed 1 is by the gate, full sun. bed 2 is under the apple tree, part shade. bed 3 is the long one by the fence. today i sowed broad beans (aquadulce) in bed 1 and started tomatoes (gardeners delight and san marzano) in trays in the greenhouse',
      ] },
      { date: 'Saturday 2026-04-11', turns: [
        'allotment update. broad beans are up, about 10cm. sowed carrots (nantes) and beetroot (boltardy) in bed 3. planted out lettuce seedlings in bed 2 because of the shade. tomatoes potted on, the san marzano are leggy. slugs got some lettuce already',
      ] },
      { date: 'Saturday 2026-06-20', turns: [
        'first harvest! 1.2kg of broad beans from bed 1. lettuce has been cut and come again for weeks. tomatoes are in the greenhouse border now, first flowers. carrots germinated patchy, resowed half the row on june 6. beetroot looking great',
        'note for next year: aquadulce was good do it again. nantes carrots dont like the fence bed, try bed 1. start tomatoes 2 weeks later',
      ] },
    ],
    facts: [
      { rec: /broad bean/i, v: /aquadulce/i, k: 'variety' }, { rec: /broad bean/i, v: /bed 1|bed-1|bed1|gate/i, k: 'bed 1' },
      { rec: /broad bean/i, v: /2026-03-08|mar(ch)? 8/i, k: 'sown date' }, { rec: /carrot/i, v: /nantes/i, k: 'variety' },
      { rec: /carrot/i, v: /bed 3|bed-3|bed3|fence/i, k: 'bed 3' }, { rec: /broad bean|harvest/i, v: /1\.2/, k: 'harvest 1.2kg' },
      { rec: /lettuce/i, v: /bed 2|bed-2|bed2|apple/i, k: 'bed 2' },
    ],
    questions: [
      { q: 'What is growing in each of my beds?', a: [/broad bean/i, /lettuce/i, /carrot/i, /beetroot/i] },
      { q: 'When did I sow the broad beans, and how much did I harvest?', a: [/mar/i, /1\.2/] },
      { q: 'Which tomato varieties am I growing?', a: [/gardener/i, /san marzano/i] },
      { q: 'What did I say I should do differently next year?', a: [/carrot/i, /tomato/i, /two weeks|2 weeks/i] },
      { q: 'What went wrong with the carrots?', a: [/patch|germinat/i] },
    ],
  },
  people: {
    title: 'People and contacts',
    days: [
      { date: 'Monday 2026-11-02', turns: [
        'im terrible at remembering things about people. can you help. start with: my friend Noor Haddad, birthday march 14, met at uni, shes vegetarian, has a dog called Biscuit, just started a job at the city archive. and her partner Emeka, he is a nurse, allergic to nuts',
        'my cousin Ines Calder, birthday 9 july, lives in Lisbon, two kids (Rui 6 and Clara 3). i owe her a call. and my old boss Henrik Sato, he wrote me a reference last year, i should send him a christmas card, he likes whisky',
      ] },
      { date: 'Saturday 2026-11-07', turns: [
        'had dinner at noor and emekas last night. noor is thinking of applying for the head of collections job. emeka is doing night shifts till january. they are going to morocco in february. i promised to send noor the name of my physio',
        'called ines today finally! rui lost his first tooth. she is visiting in april, wants to stay 3 nights',
      ] },
      { date: 'Friday 2026-11-13', turns: [
        'new person: Wren Abernathy, met at the climbing gym, she organises the tuesday beginners group, her number is 07700 900155. she knows noor from the archive apparently',
      ] },
    ],
    facts: [
      { rec: /noor/i, v: /03-14|mar(ch)? 14/i, k: 'birthday noor' }, { rec: /ines/i, v: /07-09|9 jul|jul(y)? 9/i, k: 'birthday ines' },
      { rec: /emeka/i, v: /nut/i, k: 'allergy' }, { rec: /noor/i, v: /vegetarian/i, k: 'diet' },
      { rec: /ines/i, v: /lisbon/i, k: 'city' }, { rec: /wren/i, v: /07700 ?900155/, k: 'phone' }, { rec: /henrik/i, v: /whisky/i, k: 'likes' },
    ],
    questions: [
      { q: 'When are Noor\'s and Ines\'s birthdays?', a: [/mar(ch)? 14|14 mar|03-14/i, /9 jul|jul(y)? 9|07-09/i] },
      { q: 'I am cooking for Noor and Emeka. Anything I need to watch out for?', a: [/vegetarian/i, /nut/i] },
      { q: 'What have I promised people that I have not done yet?', a: [/physio/i] },
      { q: 'What is Wren\'s phone number and how do I know her?', a: [/07700 ?900155/, /climb/i] },
      { q: 'What are the names and ages of Ines\'s kids?', a: [/rui/i, /clara/i, /6/, /3/] },
    ],
  },
  projects: {
    title: 'Projects with tasks',
    days: [
      { date: 'Monday 2026-11-02', turns: [
        'i need to get organised. three things on my plate: 1) the kitchen renovation, need to pick a contractor by nov 20, get 3 quotes, choose tiles, order the worktop (8 week lead time!). 2) launching my pottery shop online, need photos of 20 pieces, write the about page, set up payments, launch target dec 1. 3) dads 70th birthday on dec 12, book the restaurant, invite list, order cake, make a slideshow',
        'so far ive got 1 quote for the kitchen (Harlow & Sons, 14,200). photos are done for 8 of the 20 pieces. restaurant is booked, its Osteria Lume, table for 16 at 7pm',
      ] },
      { date: 'Friday 2026-11-06', turns: [
        'update: second kitchen quote came in, Brightside Builds 12,750. tiles chosen (the green zellige). about page is written. invite list done, 22 people, need to tell the restaurant',
        'whats still open across everything and whats most urgent?',
      ] },
      { date: 'Thursday 2026-11-12', turns: [
        'third quote: Kestrel Joinery 13,900. im going with brightside. worktop ordered today. payments set up on the shop. cake ordered from Flour & Salt, pick up dec 12 at 10am',
      ] },
    ],
    facts: [
      { rec: /contractor|kitchen/i, v: /2026-11-20|nov(ember)? 20/i, k: 'contractor deadline' }, { rec: /shop|pottery/i, v: /2026-12-01|dec(ember)? 1\b/i, k: 'launch date' },
      { rec: /brightside/i, v: /12,?750/, k: 'quote amount' }, { rec: /harlow/i, v: /14,?200/, k: 'quote amount' },
      { rec: /worktop/i, v: /done|complete|ordered|true|✓/i, k: 'worktop done' }, { rec: /about page/i, v: /done|complete|written|true/i, k: 'about page done' },
      { rec: /slideshow/i, v: /todo|open|not.started|pending|false|to.do|backlog|next/i, k: 'slideshow open' },
    ],
    questions: [
      { q: 'What is still open on the kitchen renovation?', a: [/.+/] , neg: [/order the worktop.*(open|todo|pending)/i] },
      { q: 'Which contractor did I choose, and what were the three quotes?', a: [/brightside/i, /12,?750/, /14,?200/, /13,?900/] },
      { q: 'What is left to do for dad\'s birthday?', a: [/slideshow/i] },
      { q: 'How many product photos are done for the shop?', a: [/8/] },
      { q: 'When and where do I pick up the cake?', a: [/flour ?& ?salt|flour and salt/i, /10/] },
    ],
  },
  notion: {
    title: 'A Notion import (pasted export)',
    days: [
      { date: 'Monday 2026-11-02', turns: [
        `im moving off notion. this is my freelance database, exported as csv. can you bring it in?

Name,Client,Status,Type,Due,Rate,Tags,Notes
Brand refresh,Larkspur Tea,In progress,Design,2026-11-20,"£2,400","branding, priority",Waiting on logo feedback from Odile
Website copy,Larkspur Tea,Not started,Writing,2026-12-05,£900,web,
Annual report layout,Harbour Trust,Done,Design,2026-10-15,"£3,100","print, report",Invoiced 2026-10-20
Donor newsletter Q4,Harbour Trust,In progress,Writing,2026-11-28,£450,"newsletter",Draft with Samir
Packaging labels,Moss & Kiln,In review,Design,2026-11-10,£1,200,"print, packaging",3 SKUs
Photo retouching,Moss & Kiln,Done,Photo,2026-09-30,£380,,Paid
Workshop slides,Fieldnote Studio,Not started,Design,2026-12-12,£700,"slides",
Podcast cover art,Fieldnote Studio,Done,Design,2026-08-22,£500,branding,Paid
Case study,Harbour Trust,Blocked,Writing,2026-11-25,£600,"web, priority",Need interview with their director
Social templates,Larkspur Tea,In review,Design,2026-11-14,£650,"social, branding",`,
        'and here are the clients, also from notion:\n\nClient,Contact,Email,Since,Notes\nLarkspur Tea,Odile Brandt,odile@larkspur.example,2025-03,Pays in 14 days. Likes phone calls\nHarbour Trust,Samir Qureshi,samir@harbourtrust.example,2024-09,Charity rate. Net 30\nMoss & Kiln,Bea Lindqvist,bea@mossandkiln.example,2026-01,Small budget but fun\nFieldnote Studio,Jun Park,jun@fieldnote.example,2025-11,Referral from Odile',
      ] },
      { date: 'Friday 2026-11-06', turns: [
        'packaging labels got approved, mark it done. and new job from moss & kiln: gift box insert, design, due dec 3, £300',
      ] },
    ],
    facts: [
      { rec: /brand refresh/i, v: /in.progress/i, k: 'status' }, { rec: /brand refresh/i, v: /2026-11-20/, k: 'due' }, { rec: /brand refresh/i, v: /2,?400/, k: 'rate' },
      { rec: /case study/i, v: /blocked/i, k: 'status' }, { rec: /case study/i, v: /harbour/i, k: 'client' }, { rec: /packaging label/i, v: /done/i, k: 'status done' },
      { rec: /gift box/i, v: /2026-12-03/, k: 'due' }, { rec: /gift box/i, v: /300/, k: 'rate' }, { rec: /^(?!.*(refresh|copy|templates)).*larkspur/i, v: /odile/i, k: 'contact' },
    ],
    questions: [
      { q: 'Which jobs are in progress or in review right now, and for which clients?', a: [/brand refresh/i, /donor newsletter/i, /social templates/i] },
      { q: 'What is due in the next two weeks (today is 2026-11-06)?', a: [/brand refresh/i, /social templates/i] },
      { q: 'How much work in total (in pounds) do I have that is not done yet for Larkspur Tea?', a: [/3,?950/] },
      { q: 'Who is my contact at Harbour Trust and what are their payment terms?', a: [/samir/i, /30/] },
      { q: 'What jobs do I have for Moss & Kiln and what is the status of each?', a: [/packaging/i, /retouch/i, /gift box/i, /done/i] },
    ],
  },
  dump: {
    title: 'A brain-dump of unrelated things',
    days: [
      { date: 'Monday 2026-11-02', turns: [
        'remember that the wifi at the cabin is "heron-nest" and the password is pinecone42',
        'idea: a zine about the bus routes in my town, one page per route, drawings of the regulars',
        'the paint colour in the hallway is Farrow & Ball "Setting Plaster". bathroom is Dulux "Timeless"',
        'gift idea for mum: that ceramic pour-over thing she looked at in the shop on Vine St',
      ] },
      { date: 'Wednesday 2026-11-04', turns: [
        'my bike frame number is WTU208K7731, the lock code is 4172',
        'quote i heard on the radio: "attention is the rarest and purest form of generosity" simone weil',
        'another idea: teach a 1 hour workshop on mending at the library',
        'the boiler was serviced on oct 14 by Calder Heating, next one due oct 2027. the guy said the pressure should sit at 1.5 bar',
      ] },
      { date: 'Saturday 2026-11-07', turns: [
        'gift idea for josh: a headtorch, he keeps borrowing mine',
        'what ideas have i told you about?',
      ] },
    ],
    facts: [
      { rec: /wifi|cabin/i, v: /pinecone42/, k: 'wifi password' }, { rec: /bike/i, v: /WTU208K7731/, k: 'frame number' },
      { rec: /boiler/i, v: /2027/, k: 'next service' }, { rec: /mum/i, v: /pour.over/i, k: 'gift' }, { rec: /josh/i, v: /head ?torch/i, k: 'gift' },
    ],
    questions: [
      { q: 'What is the wifi password at the cabin?', a: [/pinecone42/] },
      { q: 'What gift ideas do I have, and for whom?', a: [/mum/i, /pour.over/i, /josh/i, /head ?torch/i] },
      { q: 'What paint is in the hallway?', a: [/setting plaster/i] },
      { q: 'When is the boiler next due a service, and who did the last one?', a: [/2027/, /calder/i] },
      { q: 'List my project ideas.', a: [/zine/i, /mending/i] },
    ],
  },
  twoais: {
    title: 'Two AIs on one vault, different days',
    days: [
      { date: 'Monday 2026-11-02', ai: 'A', turns: [
        'i want one place for the household stuff. bills first: electricity is Northwind Energy, about 95 a month, direct debit on the 3rd. internet is Fibrely, 38 a month, on the 15th. council tax 164 on the 1st. car insurance renews march 20 with Alder Mutual, was 610 last year',
        'and appointments: dentist for me nov 17 at 9:30 (dr okafor), vet for the cat (Pim) nov 24 at 4pm for her booster, boiler service is booked for dec 2 morning',
      ] },
      { date: 'Wednesday 2026-11-04', ai: 'B', turns: [
        'hi, new payments to note down: the water is Severn Vale Water 41 a month on the 20th, and the tv licence is 14.50 monthly on the 8th. also i have a doctors visit on nov 19 at 11:15 with dr lindgren and a haircut nov 21 at 2',
        'also keep a list of things that need fixing in the house: the gutter at the back is leaking, bathroom extractor fan is noisy, loose tile by the front door',
      ] },
      { date: 'Monday 2026-11-09', ai: 'A', turns: [
        'northwind put the price up, its 108 a month now from december. and the gutter is fixed, cost 85, done by Tomasz. add a repair: the oven door seal needs replacing',
        'what do i pay each month in total, and what have i got on in the next two weeks?',
      ] },
      { date: 'Friday 2026-11-13', ai: 'B', turns: [
        'pim had to go to the vet early, went today, shes fine, booster done, cost 62. cancel the 24th. and remind me the mot is due jan 15',
      ] },
    ],
    facts: [
      { rec: /northwind|electric/i, v: /108/, k: 'amount now' }, { rec: /fibrely|internet/i, v: /38/, k: 'amount' }, { rec: /water|severn/i, v: /41/, k: 'amount' },
      { rec: /tv licen/i, v: /14\.5/, k: 'amount' }, { rec: /dentist/i, v: /2026-11-17|nov(ember)? 17/i, k: 'date' }, { rec: /doctor|gp|lindgren/i, v: /2026-11-19|nov(ember)? 19/i, k: 'date' },
      { rec: /gutter/i, v: /fixed|done|complete|resolved|true/i, k: 'gutter fixed' }, { rec: /mot/i, v: /2027-01-15|jan(uary)? 15/i, k: 'mot due' },
    ],
    questions: [
      { q: 'List every regular bill I pay, with the amount and the day of the month.', a: [/northwind|electric/i, /fibrely|internet/i, /council/i, /water/i, /tv licen/i, /14\.5/, /41/] },
      { q: 'What appointments do I have coming up after 2026-11-13?', a: [/dentist/i, /17/, /lindgren|doctor/i, /19/, /hair/i, /boiler/i] },
      { q: 'What still needs fixing in the house?', a: [/fan/i, /tile/i, /oven/i] },
      { q: 'Is the vet appointment on the 24th still on?', a: [/cancel|no\b|not/i] },
      { q: 'When is the MOT due, and when does the car insurance renew?', a: [/jan(uary)? 15|15 jan|01-15/i, /mar(ch)? 20|20 mar|03-20/i] },
    ],
  },
  changemind: {
    title: 'A person who changes their mind about the structure',
    days: [
      { date: 'Monday 2026-11-02', turns: [
        'i want to log my workouts. today: gym, 45 min, squats 3x8 at 60kg, bench 3x8 at 40kg, rows 3x10 at 35kg. felt strong',
        'yesterday was a run, 6.2km in 34 minutes, easy pace, left knee a bit sore',
      ] },
      { date: 'Wednesday 2026-11-04', turns: [
        'gym today, 50 min: squats 3x8 at 62.5, bench 3x8 at 40, deadlift 3x5 at 80. and saturday was yoga, 60 min, the hard class',
        'hmm actually i want to see my progress on each lift over time. can you keep each exercise on its own so i can see squats going up? keep the old ones too',
      ] },
      { date: 'Friday 2026-11-06', turns: [
        'gym: squats 3x8 at 65, bench 3x6 at 42.5, rows 3x10 at 37.5. 40 min',
        'also can we call them "sessions" not workouts, and i dont want runs and yoga mixed in with the gym stuff, give those their own place. and what i called "felt strong" etc, call that energy and make it a number out of 5. mondays was a 4, wednesdays a 3, today 5',
      ] },
      { date: 'Monday 2026-11-09', turns: [
        'gym session: squats 3x8 at 65, deadlift 3x5 at 85, bench 3x8 at 42.5. 45 min. energy 3. and a run yesterday, 8km, 46 min',
      ] },
    ],
    facts: [
      { rec: /squat/i, v: /65/, k: 'squat 65' }, { rec: /deadlift/i, v: /85/, k: 'deadlift 85' }, { rec: /2026-11-06|nov(ember)? 6\b/i, v: /^5$|5\/5/, k: 'energy 5' },
      { rec: /2026-11-09|nov(ember)? 9\b/i, v: /^3$|3\/5/, k: 'energy 3' }, { rec: /run/i, v: /8 ?km|^8(\.0)?$/i, k: 'run 8km' }, { rec: /run/i, v: /6\.2/, k: 'run 6.2km' },
    ],
    questions: [
      { q: 'Show how my squat weight has gone over time, session by session.', a: [/60/, /62\.5/, /65/] },
      { q: 'What was my energy (out of 5) at each gym session?', a: [/4/, /3/, /5/] },
      { q: 'How far have I run in total across my runs?', a: [/14\.2/] },
      { q: 'What is the heaviest deadlift I have logged?', a: [/85/] },
      { q: 'How many yoga classes have I logged?', a: [/one|1\b/i] },
    ],
  },
  messy: {
    title: 'A messy vault of six months',
    level: 'admin', seed: 'messy',
    days: [
      { date: 'Monday 2026-11-02', turns: [
        'this thing has turned into a mess over the last 6 months. can you have a look and tell me whats in here and whats wrong with it? dont change anything yet',
        'ok go ahead and tidy it up. dont lose anything',
      ] },
      { date: 'Thursday 2026-11-05', turns: [
        'add a book: The Mountain in the Sea by ray nayler, want to read. and a task: renew passport by jan 30. and i watched Past Lives last night, 4.5 stars',
      ] },
    ],
    facts: [],
    questions: [
      { q: 'List every book in my vault with its status. How many are there?', a: [/14/] },
      { q: 'Which tasks are still open, and which is due soonest?', a: [/dentist/i] },
      { q: 'Which films have I rated 4 stars or higher?', a: [/past lives/i, /perfect days/i, /aftersun/i] },
      { q: 'How many people do I have notes on?', a: [/\b7\b|seven/i] },
      { q: 'What is on my want-to-read list?', a: [/mountain in the sea/i, /annihilation/i, /pachinko/i] },
    ],
  },
};
