import type { ShopBook } from "./shop";
import { FREE_SHIPPING_FROM } from "./shop";

// Ready-made sets of books. A set has no discount: it costs what its books cost.
// Each one is a list of picks, best first. The books in stock are taken in order until
// they reach the set's total, so when one sells the next pick takes its place, and
// when there aren't enough left the set disappears. Books with no picture stay out.

interface Recipe {
  slug: string;
  name: string;
  about: string;
  total?: number; // cents to reach; free shipping when left out
  picks: string[]; // "title | part of the author's name"
}

const RECIPES: Recipe[] = [
  {
    slug: "world-war-2-classics", name: "World War II classics", about: "D-Day, Pearl Harbor and the great escapes, told by the people who were there and the writers who tracked them down.",
    picks: ["The Longest Day | Ryan", "A Bridge Too Far | Ryan", "The Great Escape | Brickhill", "Sink the Bismarck! | Forester", "Day of Infamy | Lord", "We Die Alone | Howarth", "\"The Good War\" | Terkel", "The Dam Busters | Brickhill", "Enola Gay | Thomas", "Currahee! | Burgett", "The Last Days of Hitler | Trevor-Roper", "The Fall of Japan | Craig", "Night Drop | Marshall", "Anzio | Blumenson"],
  },
  {
    slug: "book-club-favorites", name: "Book club favorites", about: "Novels people pass along to a friend, from Kabul to Kentucky.",
    picks: ["A Thousand Splendid Suns | Hosseini", "The Book Thief | Zusak", "Memoirs of a Geisha | Golden", "Lessons in Chemistry | Garmus", "Water for Elephants | Gruen", "The Book Woman of Troublesome Creek | Richardson", "Where'd You Go, Bernadette | Semple", "The Island of Sea Women | See", "Brooklyn | Tóibín", "The Frozen River | Lawhon", "The House of Eve | Johnson", "March | Brooks"],
  },
  {
    slug: "spy-thrillers", name: "Spy thrillers", about: "Cold War and wartime spies from Len Deighton, Jack Higgins, Ken Follett and friends.",
    picks: ["Eye of the Needle | Follett", "The Eagle Has Landed | Higgins", "Berlin Game | Deighton", "London Match | Deighton", "Spy Sinker | Deighton", "Patriot Games | Clancy", "Firefox Down! | Thomas", "Night of the Fox | Higgins", "Puppet on a Chain | MacLean", "Sea Leopard | Thomas", "Touch the Devil | Higgins", "Snow Falcon | Thomas", "Wolfsbane | Thomas", "The Eagle Has Flown | Higgins", "On Dangerous Ground | Higgins"],
  },
  {
    slug: "tudor-novels", name: "Novels of the Tudor court", about: "Henry, his wives and his daughters, with all the plotting.",
    picks: ["The Autobiography of Henry VIII | George", "Innocent Traitor | Weir", "The Secret Diary of Anne Boleyn | Maxwell", "I, Elizabeth | Miles", "The Rose Without a Thorn | Plaidy", "The Boleyn Wife | Purdy", "The Tudor Secret | Gortner", "His Last Letter: Elizabeth I and the Earl of Leicester | Westin", "Rival to the Queen | Erickson", "The Queen's Bastard | Maxwell", "The Virgin's Daughter | Andersen", "The Lady in the Tower | Plaidy", "Here Was a Man | Lofts"],
  },
  {
    slug: "submarines", name: "Submarines and U-boats", about: "American, British and German boats, many of the books by the men who served in them.",
    picks: ["Submarine! | Beach", "Clear the Bridge | O'Kane", "Wahoo | Rear Admiral", "The Silent Service | Chambliss", "U-Boats at War | Busch", "Pig Boats | Roscoe", "Submarine Commander | Bryant", "Torpedo Junction | Hickam", "The Death of the U-Boats | Hoyt", "The Hunters and the Hunted | Brennecke", "The Terrible Hours | Maas", "Combat Patrol | Blair", "Double-Edged Secrets | Holmes"],
  },
  {
    slug: "pacific-war", name: "War in the Pacific", about: "Island by island, from Wake to Okinawa.",
    picks: ["PT 109 | Donovan", "Goodbye, Darkness | Manchester", "Guadalcanal | Hoyt", "Iwo Jima | Newcomb", "Corregidor | Belote", "Wake Island | Schultz", "The Battle of Leyte Gulf | Hoyt", "The Kamikazes | Hoyt", "Valor at Okinawa | Cortesi", "Pacific War Diary 1942-1945 | Fahey", "Coral and Brass | Smith", "Bloody Buna | Mayo", "Tin Cans | Roscoe", "MacArthur's Navy | Hoyt"],
  },
  {
    slug: "air-war", name: "Aces and bombers", about: "Fighter pilots and bomber crews on both sides of World War II.",
    picks: ["The First and the Last | Galland", "God Is My Co-Pilot | Scott", "I Flew for the Führer | Knoke", "Flying Forts | Caidin", "Zero! | Okumiya", "The Cactus Air Force | Miller", "Ploesti | Dugan", "Decision Over Schweinfurt | Coffey", "Memphis Belle | Merrick", "Big Week! | Infield", "McCampbell's Heroes | Hoyt", "Five Down and Glory | Gurney", "Black Cat Raiders of WWII | Knott"],
  },
  {
    slug: "greg-iles", name: "Greg Iles", about: "Eight thrillers by one writer, enough for a long winter.",
    picks: ["Turning Angel | Iles", "The Devil's Punchbowl | Iles", "Spandau Phoenix | Iles", "Black Cross | Iles", "24 Hours | Iles", "Dead Sleep | Iles", "Sleep No More | Iles", "Blood Memory | Iles"],
  },
  {
    slug: "clive-cussler", name: "Clive Cussler adventures", about: "Shipwrecks, lost treasure and villains with very large boats.",
    picks: ["Sahara | Cussler", "Inca Gold | Cussler", "Dragon | Cussler", "Vixen 03 | Cussler", "Arctic Drift | Cussler", "Black Wind | Cussler", "The Wrecker | Cussler", "The Jungle | Cussler", "Lost City | Cussler", "Devil's Gate | Cussler", "The Assassin | Cussler", "Lost Empire | Cussler"],
  },
  {
    slug: "legal-thrillers", name: "Courtroom thrillers", about: "John Grisham, Steve Martini and more trouble at the courthouse.",
    picks: ["A Time for Mercy | Grisham", "The Testament | Grisham", "The Brethren | Grisham", "The Chamber | Grisham", "The Appeal | Grisham", "The Judge | Martini", "The Jury | Martini", "Proof Positive | Margolin", "The Exchange | Grisham", "The List | Martini", "Hard Evidence | Lescroart"],
  },
  {
    slug: "baldacci-and-flynn", name: "David Baldacci and Vince Flynn", about: "Washington secrets and the people paid to keep them.",
    picks: ["Total Control | Baldacci", "Saving Faith | Baldacci", "The Collectors | Baldacci", "Divine Justice | Baldacci", "Hell's Corner | Baldacci", "End Game | Baldacci", "Separation of Power | Flynn", "Extreme Measures | Flynn", "No Man's Land | Baldacci", "Redemption | Baldacci", "Blowback | Thor"],
  },
  {
    slug: "connelly-and-coben", name: "Michael Connelly and Harlan Coben", about: "Detectives who can't let it go, and ordinary people with a bad secret.",
    picks: ["Echo Park | Connelly", "Nine Dragons | Connelly", "The Black Box | Connelly", "Two Kinds of Truth | Connelly", "The Woods | Coben", "Promise Me | Coben", "Fool Me Once | Coben", "No Second Chance | Coben", "Dark Sacred Night | Connelly", "Don't Let Go | Coben", "The Waiting | Connelly"],
  },
  {
    slug: "royal-women", name: "Royal women, true stories", about: "Queens, duchesses and mistresses who ran more than they were supposed to.",
    picks: ["Cleopatra | Schiff", "Marie Antoinette | Fraser", "Eleanor of Aquitaine | Meade", "The Duchess | Foreman", "Madame de Pompadour | Mitford", "Lucrezia Borgia | Bradford", "The Secret Wife of Louis XIV | Buckley", "Maria Fitzherbert: The Secret Wife of George IV | Munson", "Ungrateful Daughters | Waller", "Katherine Swynford | Lucraft", "A Treasury of Royal Scandals | Farquhar"],
  },
  {
    slug: "old-west", name: "The real Old West", about: "Lewis and Clark, Crazy Horse, Custer and Wyatt Earp, all nonfiction.",
    picks: ["Undaunted Courage | Ambrose", "Crazy Horse and Custer | Ambrose", "Blood and Thunder | Sides", "The Heart of Everything That Is | Drury", "Wyatt Earp: The Life Behind the Legend | Tefertiller", "Hear That Lonesome Whistle Blow | Brown", "Custer's Fall: The Native American Side of the Story | Miller", "The Mountain Meadows Massacre | Brooks", "On Time for Disaster: The Rescue of Custer's Command | McClernand", "Soiled Doves: Prostitution in the Early West | Seagraves"],
  },
  {
    slug: "vietnam", name: "Vietnam", about: "Soldiers, pilots and river crews in their own words, plus one great long novel.",
    picks: ["The 13th Valley | Del Vecchio", "Nam | Baker", "BAT-21 | Anderson", "Charlie Company: What Vietnam Did to Us | Goldman", "On Yankee Station | Nichols", "The Battle to Save the Houston | Miller", "Mekong! | Reeves", "Inside the VC and the NVA | Lanning", "The War of the Innocents | Flood", "Skyraider | Rausa"],
  },
  {
    slug: "john-jakes", name: "John Jakes, the Kent family", about: "Five books in a row from the Kent Family Chronicles, numbers 3 to 7.", total: 1500,
    picks: ["The Seekers | Jakes", "The Furies | Jakes", "The Titans | Jakes", "The Warriors | Jakes", "The Lawless | Jakes"],
  },
  {
    slug: "churchill", name: "Churchill's Second World War", about: "Four of the six volumes: 1, 2, 5 and 6.", total: 1200,
    picks: ["The Gathering Storm | Churchill", "Their Finest Hour | Churchill", "Closing the Ring | Churchill", "Triumph and Tragedy | Churchill"],
  },
];

export interface Bundle { slug: string; name: string; about: string; books: ShopBook[]; price: number }

export const isBundle = (slug: string): boolean => RECIPES.some((r) => r.slug === slug);
export const bundlePath = (b: Pick<Bundle, "slug">): string => `/shop/bundle/${b.slug}`;
export const bundlePageTitle = (b: Bundle): string => `${b.name}: ${b.books.length} used books for $${b.price / 100} | Last Mile Books`;
export const BUNDLES_TITLE = "Used book bundles, most ship free | Last Mile Books";

// The sets that can be filled from these books.
export function bundlesFrom(all: ShopBook[]): Bundle[] {
  const byTitle = new Map<string, ShopBook[]>();
  for (const b of all) if (b.photo && b.quantity > 0) byTitle.set(b.title, [...(byTitle.get(b.title) ?? []), b]);
  return RECIPES.flatMap(({ slug, name, about, total = FREE_SHIPPING_FROM, picks }) => {
    const books: ShopBook[] = [];
    let price = 0;
    for (const pick of picks) {
      if (price >= total) break;
      const at = pick.lastIndexOf(" | ");
      const copies = (byTitle.get(pick.slice(0, at)) ?? []).filter((b) => b.author.includes(pick.slice(at + 3)));
      if (!copies.length) continue;
      const b = copies.reduce((x, y) => (y.price < x.price ? y : x)); // the cheapest copy
      books.push(b);
      price += b.price;
    }
    return price >= total ? [{ slug, name, about, books, price }] : [];
  });
}
