// Books the stream display shows first and with their covers: well-known titles, and
// writers whose books usually sell. These are picks by judgment, not sales figures.
// Titles are written without their subtitle.

const TITLES = [
  // Fiction
  "The Book Thief", "Memoirs of a Geisha", "Water for Elephants", "A Thousand Splendid Suns", "Lessons in Chemistry", "Where'd You Go, Bernadette", "Fight Club",
  "The Pillars of the Earth", "The Autobiography of Henry VIII", "The Book Woman of Troublesome Creek", "The Frozen River", "The Island of Sea Women", "The Kingmaker's Daughter",
  "Brooklyn", "Rebecca", "The Shack", "Drums of Autumn", "Comanche Moon", "Pharaoh", "The Winds of War", "War and Remembrance", "Nineteen Eighty-Four",
  "All Quiet on the Western Front", "The Bonfire of the Vanities", "Sadie", "The Lost Man", "The Mother-in-Law", "State of Terror", "A Time for Mercy", "Sahara", "Inca Gold",
  "Echo Park", "Fool Me Once", "The Eagle Has Landed", "Eye of the Needle", "Patriot Games", "The Sum of All Fears", "Without Remorse", "The Haunted Mesa", "The Last Ship",
  "Airframe", "Dragon Teeth", "The Thirty-Nine Steps", "The Case Book of Sherlock Holmes", "Space", "Bomber", "The Cross of Iron", "The 13th Valley",
  // True stories
  "A Bridge Too Far", "The Longest Day", "The Last Battle", "Pegasus Bridge", "Undaunted Courage", "Crazy Horse and Custer", "Blood and Thunder", "The Heart of Everything That Is",
  "Endurance", "The Great Escape", "The Dam Busters", "Sink the Bismarck!", "Enola Gay", "PT 109", "Day of Infamy", "At Dawn We Slept", "The Fall of Berlin 1945", "Goodbye, Darkness",
  "We Die Alone", "Panzer Commander", "Panzer Leader", "Currahee!", "Iwo Jima", "Guadalcanal", "Zero!", "The First and the Last", "Clear the Bridge", "Wahoo", "Submarine!",
  "The Terrible Hours", "Torpedo Junction", "BAT-21", "Nam", "Rogue Warrior", "Carrying the Fire", "Eyewitness Auschwitz", "A Woman in Berlin", "Hitler's Willing Executioners",
  "Inside the S.A.S.", "The Finish", "Return with Honor", "Killing Pablo", "Catch Me If You Can", "I'll Be Gone in the Dark", "Angela's Ashes", "Cleopatra", "Marie Antoinette",
  "Friends, Lovers, and the Big Terrible Thing", "The Duchess", "Dewey", "Caste", "The Final Days", "The Last Days of the Romanovs", "Wyatt Earp", "A Stillness at Appomattox",
  "My War", "The Titanic", "Every Living Thing", "Chariots of the Gods?", "The Gathering Storm", "Their Finest Hour",
  // Kids, young adult and learning
  "Ghosts", "A Series of Unfortunate Events 2", "Snow Treasure", "Breaking Dawn", "If I Stay", "Tempted", "Burned", "The Grey King", "How to Win Friends & Influence People",
  "The Purpose Driven Life", "Freakonomics", "Braving the Wilderness", "How to Know a Person", "You Can Heal Your Life", "Hyperspace", "The Road Less Traveled and Beyond",
];

const AUTHORS = [
  "John Grisham", "David Baldacci", "Michael Connelly", "Clive Cussler", "Harlan Coben", "James Patterson", "Greg Iles", "Lisa Gardner", "Vince Flynn", "Brad Thor", "John Sandford",
  "Tom Clancy", "Ken Follett", "Jack Higgins", "Robert Ludlum", "Dean Koontz", "Dean R. Koontz", "Stephen King", "Michael Crichton", "Lee Child", "C. J. Box", "Sue Grafton", "Janet Evanovich", "Patricia Cornwell",
  "Mary Higgins Clark", "Tess Gerritsen", "Nora Roberts", "Danielle Steel", "Robyn Carr", "Kristen Ashley", "Louise Penny", "Steve Berry", "Robert B. Parker", "Alistair MacLean",
  "Alison Weir", "Philippa Gregory", "Diana Gabaldon", "Wilbur Smith", "Bernard Cornwell", "Lisa See", "Jodi Picoult", "Anita Shreve", "James A. Michener", "Louis L'Amour", "Larry McMurtry",
  "Cornelius Ryan", "Stephen E. Ambrose", "Stephen Ambrose", "Max Hastings", "Antony Beevor", "Winston Churchill", "Martin Caidin", "John Toland", "Bob Woodward", "Robert A. Caro", "Robert D. Ballard", "Edwin P. Hoyt",
  "Brené Brown", "Rick Warren", "Max Lucado", "Dale Carnegie", "Raina Telgemeier", "Lemony Snicket", "Stephenie Meyer", "Dr. Seuss", "Roald Dahl", "J. K. Rowling", "Rick Riordan", "Dav Pilkey", "Jeff Kinney",
];

const key = (s: string) => s.split(":")[0].trim().toLowerCase();
const titles = new Set(TITLES.map(key));
const authors = new Set(AUTHORS.map(key));

// 2 = a well-known title, 1 = a writer who usually sells.
export const popularity = (title: string, author: string): number => (titles.has(key(title)) ? 2 : authors.has(key(author)) ? 1 : 0);
