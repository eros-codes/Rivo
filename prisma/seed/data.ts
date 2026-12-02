// Test data for `npm run db:seed`: who the people are, how the main user
// keeps them in his list, and what was said. Edit freely: the seed checks
// that every conversation makes sense before it writes anything.
//
// A conversation is a list of:
//   day(n, "HH:MM")        a new day, n days ago, starting at that time
//   ago("50m" | "3h")      a new block that starts this long before the seed runs
//   [">", "text", opts?]   from the first person (in `chats`: the main user)
//   ["<", "text", opts?]   from the other person
// opts:
//   gap: 12                minutes since the previous message (default: 0.3–3)
//   reply: -2              a reply to the message two before this one
//   react: "❤️"            the other person's reaction
//   pin: true              pinned
//   edited: true           shown as edited
//   once: true             one-time message
//   capsule: "15m"         time capsule that opens this long after the seed runs
//   fwd: "Name"            forwarded, originally written by Name

// The shapes are checked by `npm run typecheck`: a misspelt option
// ({ raect: "❤️" }) or a username that is not in `people` is an error
// before anything runs.

/** "15m", "3h", "2d" */
export type Span = `${number}${"m" | "h" | "d"}`;

export interface Person {
	username: string;
	name: string;
	gender: "m" | "f";
	/** should get a picture: prisma/seed/avatars/<username>.jpg (any username with a file there gets it) */
	photo: boolean;
	bio?: string;
	/** last online this long before the seed runs */
	lastSeen?: Span;
	privacyOnline?: "everyone" | "contacts" | "nobody";
	/** a real address to try "forgot password" with (otherwise <username>@rivo.test, which receives nothing) */
	email?: string;
}

export interface Opts {
	gap?: number;
	reply?: number;
	react?: string;
	pin?: true;
	edited?: true;
	once?: true;
	capsule?: Span;
	fwd?: string;
}
export type Line = readonly [">" | "<", string, Opts?];
export type Marker = { day: number; at: `${number}:${number}` } | { ago: Span };
export type Entry = Line | Marker;

export interface Keeping {
	pinned?: number;
	nickname?: string;
	blocked?: true;
	addedByOwner?: false;
	muted?: true;
	archived?: true;
}

export const PASSWORD = "rivo1234";
export const MAIN: Username = "arvin";

const day = (daysAgo: number, at: `${number}:${number}`): Marker => ({ day: daysAgo, at });
const ago = (span: Span): Marker => ({ ago: span });

const PEOPLE = [
	{ username: "arvin", name: "Arvin", gender: "m", photo: false, bio: "Building Rivo 💬" },
	{ username: "sara_k", name: "سارا کریمی", gender: "f", photo: true, bio: "UI/UX designer 🎨 | چای > قهوه", lastSeen: "12m" },
	{ username: "reza_m", name: "Reza Mohammadi", gender: "m", photo: true, bio: "Backend dev • Node.js", lastSeen: "3h" },
	{ username: "negar", name: "نگار", gender: "f", photo: true, lastSeen: "38m" },
	{ username: "amir_h", name: "امیر حسینی", gender: "m", photo: true, bio: "⚽ پرسپولیسی تا ابد", lastSeen: "5h", privacyOnline: "nobody" },
	{ username: "maryam_r", name: "مریم رضایی", gender: "f", photo: true, bio: "کتاب، کوه، قهوه", lastSeen: "1d" },
	{ username: "dani_dev", name: "Daniel Moradi", gender: "m", photo: true, bio: "Frontend • TypeScript • coffee", lastSeen: "5m" },
	{ username: "fateme_n", name: "فاطمه نوری", gender: "f", photo: true, lastSeen: "1h" },
	{ username: "ali_s", name: "علی صادقی", gender: "m", photo: true, bio: "سرمایه‌گذاری با سود تضمینی 📈", lastSeen: "6d" },
	{ username: "paria", name: "پریا", gender: "f", photo: true, bio: "🌙", lastSeen: "2d" },
	{ username: "hamed_r", name: "Hamed Rostami", gender: "m", photo: false, lastSeen: "21d" },
	{ username: "niloo", name: "نیلوفر احمدی", gender: "f", photo: true, bio: "سفر، عکاسی، چای دارچین", lastSeen: "30m" },
	{ username: "kian", name: "Kian 🔥", gender: "m", photo: false, bio: "تبلیغات ارزان، پیام بده 💸", lastSeen: "10d" },
	{ username: "elnaz", name: "الناز", gender: "f", photo: true, lastSeen: "4h" },
	{ username: "mohammad_j", name: "محمد جوادی", gender: "m", photo: true, lastSeen: "7d" },
	{ username: "sina", name: "سینا", gender: "m", photo: false, lastSeen: "15m" },
] as const satisfies readonly Person[];

export type Username = (typeof PEOPLE)[number]["username"];
export const people: readonly Person[] = PEOPLE;

// How the main user keeps each of them (everyone is in his list).
// addedByOwner: false → the other person added him; he never chose them.
export const mainList: Partial<Record<Username, Keeping>> = {
	sara_k: { pinned: 0 },
	fateme_n: { pinned: 1, nickname: "مامان 💛" },
	ali_s: { blocked: true },
	kian: { blocked: true, addedByOwner: false },
	sina: { muted: true },
	mohammad_j: { archived: true },
};

// Everyone else keeps the main user and a few of the others; these pairs
// always know each other (they talk in `side` below).
export const friends: readonly (readonly [Username, Username])[] = [
	["sara_k", "niloo"],
	["sara_k", "amir_h"],
	["niloo", "amir_h"],
	["reza_m", "dani_dev"],
	["amir_h", "mohammad_j"],
];

// The main user's conversations.
// unread: how many of the last messages (all theirs) he has not read
// unseen: how many of the last messages (all his) they have not read
export interface Chat {
	with: Username;
	unread?: number;
	unseen?: number;
	messages: readonly Entry[];
}
export const chats: readonly Chat[] = [
	{
		with: "sara_k",
		unread: 3,
		messages: [
			day(9, "21:05"),
			["<", "سلااام آروین 👋"],
			["<", "بیداری؟"],
			[">", "سلام سارا! آره بیدارم، چه خبر؟"],
			["<", "یه خبر خیلی خوب دارم 😍"],
			[">", "بگو ببینم!"],
			["<", "از دیجی‌کالا ایمیل اومد... برای کارآموزی طراحی محصول قبولم کردن!!! 🎉", { react: "❤️" }],
			[">", "واااای جدی؟؟ تبریک میگم! 👏👏"],
			[">", "خیلی خوشحال شدم، واقعاً حقت بود"],
			["<", "مرسیییی 🥹 هنوز باورم نمیشه"],
			["<", "سه مرحله مصاحبه داشت. مرحله‌ی آخرش یه تسک طراحی بود که دو روز وقت داشتم و تقریباً نخوابیدم 😅"],
			[">", "همونی که داشبورد سفارش‌ها بود؟"],
			["<", "آره همون! آخرش کلی روی جزئیاتش وقت گذاشتم، فکر کنم همونا کار رو درآورد"],
			[">", "از کِی شروع می‌کنی؟"],
			["<", "از اول ماه بعد. شنبه تا چهارشنبه، حضوری"],
			[">", "عالیه. باید جشن بگیریم 😄"],
			["<", "حتماً! این هفته یه شب بریم بیرون؟"],
			[">", "پنجشنبه خوبه؟"],
			["<", "پنجشنبه عالیه 👌"],
			[">", "قبوله. جاشو من انتخاب می‌کنم"],
			["<", "باشه ولی فقط پیتزا نباشه لطفاً 😂", { react: "😂" }],

			day(7, "22:40"),
			["<", "آروین Severance رو بالاخره شروع کردی؟"],
			[">", "آره دیشب سه قسمت دیدم"],
			[">", "تازه داره جذاب میشه"],
			["<", "دیدی گفتم! فصل دومش از اولی هم بهتره"],
			[">", "اسپویل نکنیاااا 😅"],
			["<", "نه بابا 🤐"],
			["<", "فقط یه چیز بگم: قسمت چهار رو حتماً با هدفون ببین"],
			[">", "چرا؟"],
			["<", "موسیقیش فوق‌العاده‌ست. خودت می‌فهمی"],
			[">", "باشه 😄 تو الان چی می‌بینی؟"],
			["<", "The Bear. فصل سه"],
			[
				"<",
				"راستش اولش فکر می‌کردم یه سریال آشپزیه و حوصله‌م سر میره، ولی اصلاً اینطوری نیست. درباره‌ی آدمیه که می‌خواد همه چی بی‌نقص باشه و همین کمال‌گرایی داره خودش و اطرافیانش رو اذیت می‌کنه. یه قسمتش هست که کل اپیزود فقط یه شب کاری توی آشپزخونه‌ست، بدون یه لحظه وقفه، و من آخرش واقعاً نفسم بند اومده بود. بازیگراش هم فوق‌العاده‌ن. اگه یه روز حوصله داشتی حتماً ببین، فکر کنم خیلی خوشت بیاد چون یه کم شبیه خودته 😄",
				{ gap: 2 },
			],
			[">", "😂 یعنی کمال‌گرام؟"],
			["<", "کمی 😌"],
			[">", "قبول دارم. می‌ذارمش تو لیستم"],
			["<", "🙌"],

			day(5, "18:20"),
			[">", "سارا یه لطفی می‌کنی؟"],
			["<", "جانم بگو"],
			[">", "نسخه‌ی جدید ریوو رو بالا آوردم، یه نگاه به UIش می‌ندازی؟ نظر یه طراح رو می‌خوام"],
			["<", "آره حتماً! لینک بده"],
			[">", "https://rivo.ir"],
			["<", "الان بازش می‌کنم"],
			["<", "خب یه دور زدم", { gap: 25 }],
			[
				"<",
				"در کل خیلی تمیز شده، مخصوصاً حالت شب. چند تا نکته به ذهنم رسید:\n۱. فاصله‌ی بین پیام‌های پشت سر هم از یه نفر یه کم زیاده، اگه کمترش کنی چت جمع‌وجورتر میشه.\n۲. رنگ تیک دوتایی (خوانده شده) با پس‌زمینه کنتراست کمی داره و توی نور زیاد سخت دیده میشه.\n۳. وقتی لیست مخاطب‌ها خالیه یه پیام راهنما بذار که آدم بدونه از کجا شروع کنه.\n۴. انیمیشن باز شدن پنل تنظیمات خیلی قشنگه 😍 دستش نزن!",
				{ gap: 4 },
			],
			[">", "واااو ممنون 🙏 دقیقاً همینو می‌خواستم"],
			[">", "مورد ۲ رو اصلاً دقت نکرده بودم"],
			["<", "تو گوشی خودم امتحان کردم، زیر نور آفتاب تقریباً دیده نمیشه"],
			[">", "اوکی همین امشب درستش می‌کنم", { edited: true }],
			["<", "یه سوال، پیام‌ها رمزنگاری میشن؟"],
			[">", "آره، هر پیام با کلید جدای خودش رمز میشه و روی سرور به صورت متن ساده ذخیره نمیشه"],
			["<", "چه باحال 😎"],
			["<", "پس دیگه نمی‌تونی پیامامو بخونی 😏"],
			[">", "😂 دقیقاً"],
			["<", "اگه بخوای یه آیکون جدید هم برات طراحی می‌کنم"],
			[">", "جدی؟ عالی میشه!", { react: "❤️" }],
			["<", "آخر هفته چند تا طرح برات می‌فرستم"],

			day(3, "11:15"),
			["<", "آروین پس‌فردا پایه‌ای بریم دربند؟"],
			["<", "با نیلوفر و امیر"],
			[">", "آره پایه‌م! ساعت چند؟"],
			["<", "صبح زود که شلوغ نشه، ۷ خوبه؟"],
			[">", "۷ یه کم سخته ولی باشه 😅"],
			["<", "😂 قول میدم صبحونه مهمون من"],
			[">", "با این شرط قبول 😄"],
			["<", "قرار کوه: ساعت ۷ صبح، میدون تجریش، جلوی ورودی مترو 📍", { pin: true }],
			[">", "اوکی 👍 من از خونه با مترو میام", { reply: -1 }],
			["<", "کفش مناسب بپوش، دفعه‌ی قبل امیر با کتونی اومد و کل مسیر لیز خورد 😂"],
			[">", "😂😂 یادمه"],
			[">", "چیزی لازمه من بیارم؟"],
			["<", "اگه فلاسک داری چای بیار"],
			["<", "من خوراکی میارم"],
			[">", "فلاسک دارم، چای هم با من ☕"],
			["<", "عالی 🙌"],
			["<", "راستی هوا رو چک کردم، صبح یه کم سرده. لباس گرم بیار", { gap: 40 }],
			[">", "مرسی که گفتی 🙏", { reply: -1 }],

			day(1, "20:30"),
			["<", "مرسی بابت امروز، خیلی خوش گذشت ☺️"],
			[">", "به منم خیلی خوش گذشت! جای دنج خوبی پیدا کردیم"],
			["<", "اون آبشاره عالی بود"],
			["<", "عکسا رو توی گروه گذاشتم"],
			[">", "دیدم، عکس دسته‌جمعیه خیلی خوب شده"],
			["<", "کار امیره، بالاخره یه عکس درست گرفت 😂"],
			[">", "😂 تاریخی بود"],
			[">", "فلاسک چای هم قبل از رسیدن به بالا تموم شد"],
			["<", "تقصیر نیلوفر بود، سه لیوان خورد 😅"],
			[">", "😂😂", { reply: -1 }],
			[
				"<",
				"دفعه‌ی بعد بریم توچال؟ شنیدم مسیر شیرپلا تو پاییز خیلی قشنگه، برگ‌ها زرد و نارنجی میشن و هوا هم دیگه گرم نیست. فقط باید یه کم زودتر راه بیفتیم که به تاریکی نخوریم.",
			],
			[">", "حتماً! فقط این بار ساعت ۷ نه لطفاً 😅"],
			["<", "😂 قول نمیدم"],

			ago("55m"),
			[">", "سارا اون آیکونا رو فرستادی؟ فکر کنم ایمیلش نیومده"],
			["<", "وای ببخشید یادم رفت 🙈", { gap: 6 }],
			["<", "امشب حتماً می‌فرستم"],
			[">", "مرسی، عجله‌ای نیست"],
			["<", "راستی یه سوال", { gap: 20 }],
			["<", "کسی رو می‌شناسی که بک‌اند Node.js کار کنه؟ تیممون دنبال یه نفره"],
			[">", "رضا رو یادته؟ خیلی خوبه، می‌تونم معرفیش کنم"],
			[">", "فکر کنم دنبال کار پاره‌وقت هم هست"],
			["<", "عالی میشه!"],
			["<", "اگه رزومه‌ش رو داری برام بفرست"],
			["<", "یا بهش بگو مستقیم به خودم پیام بده 🙏"],
		],
	},
	{
		with: "niloo",
		messages: [
			day(16, "19:00"),
			["<", "آروین سلام 🌸"],
			["<", "یه پیشنهاد دارم"],
			[">", "سلام نیلو! بگو"],
			[
				"<",
				"بچه‌ها دارن برای اوایل آبان برنامه‌ی سفر می‌چینن، می‌خوایم بریم یزد. سه روز، با قطار رفت و برگشت. سارا و امیر هستن، مهسا هم احتمالاً میاد. برای اقامت یه خونه‌ی سنتی توی محله‌ی فهادان در نظر گرفتیم که حیاط و حوض داره. تو هم میای؟",
				{ gap: 2 },
			],
			[">", "واای یزد! خیلی وقته می‌خوام برم"],
			[">", "تاریخ دقیقش کِیه؟"],
			["<", "پنجشنبه ۸ آبان تا یکشنبه ۱۱ آبان"],
			[">", "بذار کارامو چک کنم، فردا خبر میدم"],
			["<", "باشه ولی زود بگو که بلیط قطار تموم نشه"],
			[">", "حتماً"],

			day(15, "13:20"),
			[">", "نیلو من هستم 🙌"],
			["<", "ایول!!! 🎉", { react: "😍" }],
			["<", "پس بلیط تو رو هم می‌گیرم"],
			[">", "مرسی، هزینه‌شو برات کارت به کارت می‌کنم"],
			["<", "باشه بعداً حساب می‌کنیم"],

			day(12, "21:45"),
			[
				"<",
				"برنامه‌ی پیشنهادی رو نوشتم، نظرت رو بگو:\n\nروز اول: رسیدن صبح، صبحونه توی اقامتگاه، بعد مسجد جامع و کوچه‌های بافت تاریخی. عصر باغ دولت‌آباد و شب شام توی یه رستوران سنتی.\n\nروز دوم: صبح زود حرکت به سمت کویر، ظهر خرانق و چک‌چک، غروب توی کویر و شب ستاره‌ها ✨\n\nروز سوم: آتشکده و برج‌های خاموشان، بعدازظهر خرید پشمک و باقلوا، شب حرکت به سمت تهران.",
				{ edited: true },
			],
			[">", "عالیه! فقط روز دوم خیلی فشرده نیست؟", { gap: 8 }],
			["<", "یه کم هست، ولی تور کویر همینطوریه"],
			[">", "اوکی قبول. برای شب کویر لباس گرم لازمه دیگه؟"],
			["<", "آره خیلی سرده، حتماً کاپشن بیار"],
			[">", "👍", { reply: -1 }],
			["<", "ماشین روز دوم رو هم از طریق اقامتگاه رزرو کردیم"],
			[">", "کلاً چند نفریم؟"],
			["<", "پنج نفر، با راننده شیش"],
			[">", "عالیه"],
			[
				">",
				"راستی من دوربین بابام رو میارم، اون لنز واید داره که برای عکاسی از آسمون شب خیلی خوبه. فقط سه‌پایه ندارم، اگه کسی داره بیاره، وگرنه یه دونه از دوستم قرض می‌گیرم.",
			],
			["<", "امیر سه‌پایه داره، بهش میگم بیاره 📷"],
			[">", "ایول"],

			day(4, "17:10"),
			["<", "بلیطا اومد 🎫"],
			["<", "قطار ساعت ۲۱:۳۰ از ایستگاه راه‌آهن تهران، واگن ۴، کوپه‌ی ۳", { pin: true }],
			[">", "مرسی نیلو 🙏 چقدر شد؟"],
			["<", "نفری یک میلیون و هشتصد، رفت و برگشت"],
			[">", "الان می‌فرستم"],
			[">", "فرستادم ✅", { gap: 5 }],
			["<", "رسید، مرسی 💛"],

			ago("3h"),
			["<", "آروین لیست وسایل لازم رو توی گروه گذاشتم، یه نگاه بنداز"],
			[">", "باشه الان نگاه می‌کنم"],
			[">", "چراغ‌قوه هم اضافه کن، شب کویر خیلی تاریکه", { gap: 4 }],
			["<", "راست میگی، اضافه کردم 👌", { reply: -1 }],
		],
	},
	{
		with: "reza_m",
		messages: [
			day(11, "10:05"),
			["<", "سلام آروین، وقت داری یه سوال بپرسم؟"],
			[">", "سلام رضا، آره بگو"],
			["<", "توی پروژه‌مون از Socket.IO استفاده می‌کنیم. وقتی اینترنت کاربر قطع و وصل میشه، بعضی پیاما دوبار ذخیره میشن"],
			["<", "تو ریوو این مشکل رو چطوری حل کردی؟"],
			[
				">",
				"منم دقیقاً همین مشکل رو داشتم. راه‌حلش اینه که کلاینت برای هر پیام یه شناسه‌ی یکتا بسازه (مثلاً یه UUID) و همراه پیام بفرسته. سرور روی (senderId, clientId) یه unique constraint داره، پس اگه همون پیام دوباره برسه، به جای ذخیره‌ی دوباره همون پیام قبلی رو برمی‌گردونه. اینطوری ارسال idempotent میشه و کلاینت با خیال راحت می‌تونه دوباره بفرسته.",
				{ gap: 3 },
			],
			["<", "آهان! چه ساده و تمیز"],
			["<", "یعنی اگه ack نرسه، کلاینت دوباره می‌فرسته و مشکلی پیش نمیاد؟"],
			[">", "دقیقاً"],
			[">", "فقط حواست باشه clientId رو قبل از اولین ارسال بسازی و توی outbox نگهش داری، نه موقع هر بار تلاش دوباره"],
			["<", "👌 مرسی، امروز پیاده‌ش می‌کنم", { react: "👍" }],

			day(6, "15:30"),
			["<", "کار کرد 🎉 دیگه پیام تکراری نداریم"],
			[">", "عالیه 👏"],
			["<", "یه سوال دیگه: وقتی کاربر آفلاین بوده و برمی‌گرده، همه‌ی پیاما رو دوباره می‌گیرین؟"],
			[">", "نه، یه endpoint داریم به اسم changes که فقط تغییرات بعد از یه زمان مشخص رو برمی‌گردونه"],
			[">", "برای پیامای حذف‌شده هم tombstone برمی‌گردونه که کلاینت بدونه باید پاکشون کنه"],
			["<", "tombstone رو نمی‌دونستم! جالبه"],
			[">", "یه نکته‌ی مهم: زمان since رو ده ثانیه عقب‌تر بگیر، که اگه ترتیب commitها یه کم جابه‌جا بود چیزی از دست نره"],
			["<", "هوشمندانه 😄"],
			["<", "کدش open source هست؟"],
			[">", "فعلاً نه، ولی بخشای مهمش رو برات می‌فرستم"],
			["<", "مرسی رفیق 🙏"],

			day(2, "09:40"),
			[">", "رضا اینم تنظیم nginx که گفتم:"],
			[
				">",
				'location /socket.io/ {\n  proxy_pass http://localhost:3000;\n  proxy_http_version 1.1;\n  proxy_set_header Upgrade $http_upgrade;\n  proxy_set_header Connection "upgrade";\n}',
			],
			["<", "عالیه، دقیقاً همینو می‌خواستم", { gap: 12 }],
			["<", "مشکل وب‌سوکت پشت nginx همین Upgrade بود"],
			[">", "آره، بدون این دو تا هدر اتصال میفته روی polling"],
			["<", "حل شد ✅", { gap: 30, react: "🔥" }],

			day(2, "18:00"),
			["<", "راستی آخر هفته یه دورهمی بک‌اندیا داریم، میای؟"],
			[">", "کجا؟"],
			["<", "یه کافه نزدیک ولیعصر، پنجشنبه ساعت ۶"],
			[">", "اگه کارم تموم شه میام"],
			["<", "👍"],
		],
	},
	{
		with: "amir_h",
		unread: 1,
		messages: [
			day(8, "23:10"),
			["<", "دیدی بازی رو؟؟؟"],
			[">", "آره بابا، دقیقه‌ی ۹۰ گل خوردیم 😭"],
			["<", "داور واقعاً افتضاح بود"],
			[">", "اون پنالتی اصلاً پنالتی نبود"],
			["<", "صد درصد! تو تکرار معلوم بود اول توپ رو زده"],
			[">", "بی‌خیال، هفته‌ی بعد جبران می‌کنیم"],
			["<", "ان‌شاالله 🤞"],

			day(4, "20:00"),
			["<", "آروین FIFA جدید رو گرفتی؟"],
			[">", "نه هنوز، خوبه؟"],
			["<", "خیلی! گیم‌پلیش خیلی بهتر شده"],
			["<", "امشب آنلاین شو یه دست بزنیم"],
			[">", "امشب نمی‌تونم، باید یه باگ رو درست کنم 😩"],
			["<", "باز این ریوو 😂"],
			[">", "😂 دیگه داره تموم میشه"],
			["<", "همینو ماه پیش هم گفتی"],
			[">", "🤐", { reply: -1 }],

			day(3, "12:00"),
			["<", "پس‌فردا میای دربند دیگه؟"],
			[">", "آره، تو چی؟"],
			["<", "منم هستم. فقط این بار کفش کوه می‌پوشم 😅"],
			[">", "😂 سارا هنوز داره درباره‌ی دفعه‌ی قبل حرف می‌زنه"],

			ago("5h"),
			["<", "عکسای دیروز رو دیدی؟"],
			[">", "آره، عکس دسته‌جمعیه عالی شده"],
			["<", "😎 دیدی گفتم عکاسیم خوبه", { react: "😂" }],
			[">", "این یکی رو قبول دارم 😄", { reply: -1 }],
			["<", "یه سری عکس دیگه هم دارم، شب برات می‌فرستم", { gap: 20 }],
		],
	},
	{
		with: "dani_dev",
		unseen: 1,
		messages: [
			day(10, "16:00"),
			["<", "Hey Arvin! Saw your post about Rivo on LinkedIn 👀"],
			[">", "Hey Dani! Thanks for checking it out 😄"],
			["<", "Looks really clean. What's the stack?"],
			[">", "Express 5 + Socket.IO + Prisma/Postgres on the server, React 19 + TypeScript on the client"],
			["<", "Nice. No Next.js?"],
			[">", "Nope, plain React with esbuild. The whole client builds in under a second"],
			["<", "That's wild 🔥"],
			["<", "How do you handle state? Redux?"],
			[
				">",
				"No Redux. A few tiny stores with useSyncExternalStore, one per concern: messages, contacts, connection, outbox. Each store keeps a map plus a version number, and components subscribe to just the slice they need. It's maybe 60 lines in total, and re-renders stay cheap even in long chats.",
				{ gap: 3, edited: true },
			],
			["<", "Love that. Way less boilerplate", { react: "💯" }],

			day(5, "11:20"),
			["<", "Quick question: are you using a service worker for push?"],
			[">", "Yes, Web Push with VAPID keys. The service worker shows the notification and opens the right chat on click"],
			["<", "Did you have issues with iOS?"],
			[">", "A few. It only works when the site is added to the home screen"],
			["<", "Ugh, Apple 🙄"],
			[">", "😂 yep"],
			[">", "Btw your TypeScript tips last week saved me hours", { gap: 15 }],
			["<", "Glad it helped! 🙌"],

			ago("2h"),
			["<", "Btw we're hiring a frontend dev. If you know anyone, send them my way"],
			[">", "Will do! I might know someone 👀", { gap: 4 }],
		],
	},
	{
		with: "fateme_n",
		unread: 1,
		messages: [
			day(6, "13:00"),
			["<", "سلام پسرم، ناهار خوردی؟"],
			[">", "سلام مامان جان، آره خوردم"],
			["<", "چی خوردی؟"],
			[">", "ماکارونی 😅"],
			["<", "باز ماکارونی؟ 🤦‍♀️ آخر هفته بیا خونه، قورمه‌سبزی درست می‌کنم"],
			[">", "چشم حتماً میام ❤️", { react: "❤️" }],

			day(2, "22:15"),
			["<", "رسیدی خونه؟"],
			[">", "آره مامان، رسیدم"],
			["<", "خداروشکر. هوا سرد شده، لباس گرم بپوش"],
			[">", "چشم 😊"],

			ago("1h"),
			["<", "فردا یادت نره به مادربزرگ زنگ بزنی، تولدشه 🎂"],
		],
	},
	{
		with: "ali_s",
		messages: [
			day(20, "16:40"),
			["<", "سلام، آروین؟"],
			[">", "سلام، بله. شما؟"],
			["<", "علی هستم، از دوستای کیوان. یه پیشنهاد کاری برات دارم"],
			[">", "بفرمایید"],
			[
				"<",
				"یه سرمایه‌گذاری خیلی سودآور هست، ماهی ۳۰ درصد سود تضمینی. فقط کافیه ۵۰ میلیون واریز کنی و دو نفر دیگه رو هم معرفی کنی. من خودم سه ماهه توشم و ماشین خریدم 😎",
			],
			[">", "ممنون، علاقه‌ای ندارم"],

			day(18, "10:00"),
			["<", "آروین جان فکراتو کردی؟ ظرفیت داره پر میشه"],
			["<", "فقط تا امشب وقت هست"],
			["<", "؟؟؟", { gap: 180 }],
		],
	},
	{
		with: "maryam_r",
		unread: 2,
		messages: [
			day(12, "18:00"),
			["<", "سلام آروین 🌷"],
			["<", "کتابی که گفتی رو خوندم، «صد سال تنهایی»"],
			[">", "سلام! خب؟ چطور بود؟"],
			[
				"<",
				"خیلی عجیب و قشنگ بود. اولش اسم‌ها گیجم کرده بود چون همه اسمشون شبیه همه‌ست، ولی بعد یه شجره‌نامه برای خودم کشیدم و راحت‌تر شد 😅 آخرش هم یه حس غم عجیبی داشت که هنوز باهامه.",
			],
			[">", "دقیقاً همین حس رو منم داشتم"],
			[">", "حالا نوبت توئه یه کتاب پیشنهاد بدی"],
			["<", "«بوف کور» رو خوندی؟"],
			[">", "نه هنوز"],
			["<", "پس شروعش کن 😌"],

			day(2, "23:40"),
			["<", "این پیام رو دو روز پیش نوشتم که امروز بخونی 😄 امیدوارم هفته‌ی خوبی رو شروع کرده باشی ✨", { capsule: "15m" }],
			["<", "یه پیام زمان‌دار برات فرستادم، ببینیم یادت می‌مونه بازش کنی یا نه ⏳"],
		],
	},
	{
		with: "negar",
		unread: 2,
		messages: [
			day(1, "14:05"),
			["<", "سلام آروین، ببخشید مزاحم میشم"],
			["<", "جزوه‌ی پایگاه داده رو داری؟ جلسه‌ی پنجم و ششم رو نبودم"],
			[">", "سلام، آره دارم. فردا سر کلاس میارم کپی بگیری"],
			["<", "مرسی واقعاً 🙏"],

			ago("40m"),
			["<", "جزوه رو کپی گرفتم، خیلی ممنون 🌸"],
			["<", "فقط صفحه‌ی ۱۲ رو نتونستم بخونم، دستخطت یه کم... 😅"],
		],
	},
	{
		with: "mohammad_j",
		messages: [
			day(25, "12:30"),
			["<", "سلام آروین، شماره‌ی جدیدمه، سیو کن"],
			[">", "سلام محمد، باشه سیو کردم 👍"],
			["<", "🙏"],
		],
	},
	{
		with: "sina",
		unread: 2,
		messages: [
			day(3, "19:00"),
			["<", "داداش رمز وای‌فای خونه‌ی ما رو می‌خواستی"],
			[">", "آره، همون که دفعه‌ی قبل اومدم وصل شدم"],

			ago("20m"),
			["<", "رمز: Sina_1404_home 🔐", { once: true }],
			["<", "یه‌بار مصرفه، یادداشتش کن 😄"],
		],
	},
	// paria, hamed_r, kian and elnaz: in the list, never written to
];

// The main user's Saved Messages.
export const saved: readonly Entry[] = [
	day(20, "08:10"),
	[">", "ایده: حالت شب خودکار بر اساس ساعت غروب 🌙"],
	day(13, "23:30"),
	[">", "لیست کتاب: بوف کور، صد سال تنهایی ✔️، کیمیاگر"],
	day(4, "17:20"),
	[">", "قطار ساعت ۲۱:۳۰ از ایستگاه راه‌آهن تهران، واگن ۴، کوپه‌ی ۳", { fwd: "نیلوفر احمدی" }],
	day(1, "09:00"),
	[">", "کارهای این هفته:\n- رفع باگ تیک دوتایی (کنتراست)\n- تست بکاپ دیتابیس\n- جواب ایمیل دانشگاه\n- خرید کاپشن برای سفر یزد"],
	ago("30m"),
	[">", "https://rivo.ir/chat"],
];

// Conversations between the others (">" is the first of the pair).
export interface Side {
	between: readonly [Username, Username];
	messages: readonly Entry[];
}
export const side: readonly Side[] = [
	{
		between: ["sara_k", "niloo"],
		messages: [
			day(3, "20:00"),
			[">", "نیلو بلیط قطار رو گرفتی؟"],
			["<", "آره، برای همه گرفتم 🎫"],
			[">", "ایول 😍"],
			["<", "فقط امیر هنوز پولشو نداده 😒"],
			[">", "😂 بهش یادآوری می‌کنم"],
		],
	},
	{
		between: ["reza_m", "dani_dev"],
		messages: [
			ago("90m"),
			[">", "Hey Dani, Arvin said you're hiring?"],
			["<", "Yes! Can you send me your CV?"],
			[">", "Sent it to your email 📩"],
			["<", "Got it, I'll get back to you this week 🙌"],
		],
	},
	{
		between: ["amir_h", "mohammad_j"],
		messages: [
			day(8, "18:00"),
			[">", "محمد بازی امشب رو کجا ببینیم؟"],
			["<", "بیا خونه‌ی ما"],
			[">", "👍"],
		],
	},
];

// ─── Groups and channels ───────────────────────────────────────────────────
// A group's conversation is a list of:
//   day(n, "HH:MM") / ago("3h")       as above
//   ["sara_k", "text", opts?]         a message from that member
//   { add: ["negar"], by: "sara_k" }  someone added people
//   { join: "elnaz" }                 someone joined with the invite link
//   { leave: "hamed_r" }              someone left
//   { title: "New name", by: "x" }    renamed
// It starts with "X created the group" by its owner (a channel: no line).
// opts as above, plus:
//   reacts: ["❤️", "😂"]              reactions, each by another member
// A channel's posts are its admins'. Views: who of its subscribers read them.

export interface GroupOpts extends Opts {
	reacts?: readonly string[];
}
export type GroupLine = readonly [Username, string, GroupOpts?];
export type GroupEvent = { add: readonly Username[]; by: Username } | { join: Username } | { leave: Username } | { title: string; by: Username };
export type GroupEntry = GroupLine | GroupEvent | Marker;

export interface Group {
	type: "group" | "channel";
	title: string;
	about?: string;
	/** a public @name (channels) */
	username?: string;
	owner: Username;
	admins?: readonly Username[];
	/** in it from the start (besides its owner and admins) */
	members: readonly Username[];
	/** when it was made */
	created: Marker;
	/** a channel: posts show their admin's name */
	signed?: true;
	/** how the main user keeps it */
	keeping?: Keeping;
	/** how many of the last messages (none of them his) the main user has not read */
	unread?: number;
	messages: readonly GroupEntry[];
}

export const groups: readonly Group[] = [
	{
		type: "group",
		title: "کوه‌نوردی جمعه‌ها ⛰️",
		about: "هر جمعه صبح یه مسیر. هر کی پایه‌ست بگه.",
		owner: "sara_k",
		members: ["arvin", "niloo", "amir_h", "maryam_r"],
		created: day(30, "10:00"),
		keeping: { pinned: 2 },
		unread: 4,
		messages: [
			day(30, "10:01"),
			["sara_k", "سلام به همه 👋 این گروه رو زدم که برنامه‌ی کوه رو اینجا هماهنگ کنیم"],
			["niloo", "ایول 😍"],
			["amir_h", "من هستم، فقط ساعت ۶ صبح نه 😅"],
			["sara_k", "😂 قول نمیدم", { reply: -1 }],

			day(5, "21:30"),
			["sara_k", "جمعه دربند؟ مسیر آبشار دوقلو. کی هست؟"],
			["niloo", "من هستم 🙋‍♀️"],
			["arvin", "منم هستم"],
			["amir_h", "هستم، این بار با کفش کوه 😂", { reacts: ["😂", "😂"] }],
			["maryam_r", "من این هفته نمی‌تونم، امتحان دارم 😔"],
			["sara_k", "موفق باشی مریم 🌷", { reply: -1 }],
			["sara_k", "قرار: جمعه ساعت ۷ صبح، میدون تجریش، جلوی ورودی مترو 📍", { pin: true, gap: 12 }],
			["arvin", "👍"],

			day(3, "08:40"),
			["niloo", "من رسیدم، کجایید؟"],
			["sara_k", "دو دقیقه دیگه می‌رسم"],
			["arvin", "منم تو متروام، ایستگاه بعدی"],
			["amir_h", "خواب موندم 🤦‍♂️ ده دقیقه دیگه می‌رسم", { gap: 6 }],

			day(3, "17:20"),
			["sara_k", "مرسی از همه، خیلی خوش گذشت 🥹"],
			["niloo", "اون آبشار واقعاً قشنگ بود"],
			["amir_h", "عکسا رو شب می‌فرستم، دارم ادیتشون می‌کنم 📸"],
			["arvin", "فلاسک چای قبل از رسیدن به بالا تموم شد 😅"],
			["sara_k", "تقصیر نیلو بود، سه لیوان خورد 😂", { reply: -1, reacts: ["😂"] }],

			ago("2h"),
			["sara_k", "جمعه‌ی بعد توچال؟ مسیر شیرپلا"],
			["niloo", "پایه‌م 🙌"],
			["amir_h", "منم هستم"],
			["sara_k", "@arvin تو چی؟ 👀"],
		],
	},
	{
		type: "group",
		title: "سفر یزد 🏜️",
		owner: "niloo",
		members: ["arvin", "sara_k", "amir_h"],
		created: day(16, "19:30"),
		messages: [
			day(16, "19:31"),
			["niloo", "گروه سفر یزد! همه‌ی هماهنگیا اینجا 🎒"],
			["sara_k", "😍😍"],
			["niloo", "تاریخ: پنجشنبه ۸ آبان تا یکشنبه ۱۱ آبان. رفت و برگشت با قطار", { pin: true }],
			["amir_h", "اقامتگاه رو گرفتی؟"],
			["niloo", "آره، یه خونه‌ی سنتی تو محله‌ی فهادان، حیاط و حوض داره"],

			day(4, "17:15"),
			["niloo", "بلیطا اومد 🎫 نفری یک میلیون و هشتصد، رفت و برگشت"],
			["arvin", "فرستادم ✅"],
			["sara_k", "منم فرستادم"],
			["amir_h", "منم امشب می‌فرستم 🙏"],
			["niloo", "امیر یادت نره 😒", { gap: 600 }],

			ago("3h"),
			[
				"niloo",
				"لیست وسایل:\n- کاپشن (شب کویر خیلی سرده)\n- کفش راحت\n- کرم ضدآفتاب و عینک\n- پاوربانک\n- چراغ‌قوه\n- دوربین و سه‌پایه (امیر)\n- فلاسک چای (آروین ☕)",
				{ edited: true, pin: true },
			],
			["arvin", "چراغ‌قوه هم اضافه کن، شب کویر خیلی تاریکه", { reply: -1 }],
			["niloo", "اضافه کردم 👌"],
			["amir_h", "سه‌پایه رو میارم 📷", { reacts: ["👍"] }],
		],
	},
	{
		type: "group",
		title: "Rivo Beta Testers 🧪",
		about: "Find a bug in Rivo? Tell us here. Every report helps 🙏",
		owner: "arvin",
		admins: ["sara_k"],
		members: ["reza_m", "dani_dev", "negar", "hamed_r"],
		created: day(14, "12:00"),
		keeping: { pinned: 3 },
		unread: 2,
		messages: [
			day(14, "12:01"),
			["arvin", "Hey everyone 👋 Thanks for testing Rivo! Post anything weird you see here: bugs, ideas, things that confuse you."],
			["dani_dev", "Excited to try it 🚀"],
			["reza_m", "سلام 👋 از امروز تستش می‌کنم"],
			["arvin", "How to report: what you did, what you expected, what happened, and which phone/browser.", { pin: true }],

			day(12, "23:10"),
			["negar", "سلام، وقتی گوشی رو قفل می‌کنم و برمی‌گردم، پیامای جدید تا رفرش نکنم نمیان"],
			["arvin", "مرسی نگار! کدوم گوشی؟", { reply: -1 }],
			["negar", "آیفون ۱۳، سافاری"],
			["arvin", "پیدا کردم، وصل شدن دوباره‌ی سوکت بعد از قفل گوشی بود. درست شد ✅", { gap: 300, reacts: ["🔥", "👏"] }],
			{ add: ["sina", "elnaz"], by: "sara_k" },
			["sina", "سلام بچه‌ها 👋"],

			day(9, "16:45"),
			["dani_dev", "Dark mode: the double ticks are almost invisible in sunlight"],
			["sara_k", "Yes! I told Arvin the same thing 😅", { reply: -1 }],
			["arvin", "Fixed in tonight's build: more contrast for the ticks"],
			{ leave: "hamed_r" },

			day(2, "20:00"),
			["arvin", "New build is up: groups and channels 🎉 Please try making a group, adding people, and the invite link."],
			["reza_m", "تست کردم، لینک دعوت عالی کار می‌کنه 👌"],
			["elnaz", "یه سوال، ادمین می‌تونه پیام بقیه رو پاک کنه؟"],
			["arvin", "آره، اگه دسترسیش رو داشته باشه", { reply: -1 }],

			ago("45m"),
			["dani_dev", "Found one: if you rename a group while someone is typing, their typing indicator sticks"],
			["sina", "منم دیدمش 👀", { reply: -1 }],
		],
	},
	{
		type: "group",
		title: "پایگاه داده - گروه ۲",
		about: "گروه درس پایگاه داده. جزوه، تمرین، تاریخ امتحان.",
		owner: "elnaz",
		admins: ["negar"],
		members: ["arvin", "mohammad_j", "maryam_r"],
		created: day(28, "09:00"),
		keeping: { muted: true },
		unread: 9,
		messages: [
			day(28, "09:01"),
			["elnaz", "سلام به همه، گروه درس پایگاه داده‌ست. لطفاً فقط درباره‌ی درس 🙏"],
			{ join: "sina" },
			{ join: "paria" },
			["negar", "تمرین سری اول تا شنبه‌ست", { pin: true }],

			day(10, "18:00"),
			["paria", "کسی جواب سوال ۳ تمرین دوم رو داره؟ نرمال‌سازی رو نمی‌فهمم"],
			["arvin", "سوال ۳ رو باید تا BCNF ببری. اول وابستگی‌های تابعی رو پیدا کن، بعد هر جا سمت چپ کلید نبود جدولو بشکن", { gap: 20 }],
			["paria", "آهان مرسی 🙏", { reply: -1 }],
			{ title: "پایگاه داده - گروه ۲ (۱۴۰۴)", by: "elnaz" },

			day(1, "10:00"),
			["negar", "استاد گفت امتحان میان‌ترم هفته‌ی بعد سه‌شنبه‌ست 😱"],
			["sina", "جدی؟؟"],
			["paria", "تا کجا؟"],
			["negar", "تا آخر نرمال‌سازی", { reply: -1 }],
			["elnaz", "جزوه‌ی جلسه‌ی پنجم و ششم رو کسی داره؟"],
			["negar", "آروین داره، من ازش کپی گرفتم"],
			["sina", "@arvin میشه عکسشو بفرستی؟ 🙏"],

			ago("25m"),
			["elnaz", "یه جلسه‌ی رفع اشکال بذاریم قبل امتحان؟"],
			["paria", "دوشنبه عصر خوبه؟"],
		],
	},
	{
		type: "group",
		title: "خانواده 💛",
		owner: "fateme_n",
		members: ["arvin", "paria"],
		created: day(60, "20:00"),
		keeping: { pinned: 4 },
		unread: 1,
		messages: [
			day(60, "20:01"),
			["fateme_n", "اینم گروه خانواده 😊"],

			day(6, "13:30"),
			["fateme_n", "جمعه ناهار همه خونه‌ی ما، قورمه‌سبزی 🍲"],
			["paria", "جاااان 😍"],
			["arvin", "حتماً میام ❤️", { reacts: ["❤️"] }],

			day(2, "21:00"),
			["paria", "آروین فردا منو تا دانشگاه می‌رسونی؟"],
			["arvin", "ساعت چند؟"],
			["paria", "۸ 🙏"],
			["arvin", "باشه، ۷:۴۵ دم در باش", { reply: -1 }],

			ago("50m"),
			["fateme_n", "یادتون نره فردا تولد مادربزرگه 🎂 همه زنگ بزنید"],
		],
	},
	{
		type: "group",
		title: "Backend Devs Tehran",
		about: "Node, Go, databases, and coffee ☕",
		owner: "reza_m",
		members: ["arvin", "dani_dev", "hamed_r"],
		created: day(40, "15:00"),
		keeping: { archived: true },
		messages: [
			day(40, "15:01"),
			["reza_m", "A small group for backend people. Meetups, questions, war stories."],
			["hamed_r", "👋"],

			day(8, "11:00"),
			["dani_dev", "Anyone used Prisma 7 with the new driver adapters?"],
			["arvin", "Yes, on Rivo. Faster cold starts, and no more binary engine to ship", { reply: -1 }],
			["reza_m", "Postgres or MySQL?"],
			["arvin", "Postgres"],

			day(2, "18:10"),
			["reza_m", "Meetup Thursday 6pm, the café near Valiasr ☕"],
			["dani_dev", "I'll be there"],
		],
	},
	{
		type: "channel",
		title: "Rivo Updates",
		about: "What's new in Rivo, as it ships 🚀",
		username: "rivo_updates",
		owner: "arvin",
		members: ["sara_k", "reza_m", "dani_dev", "negar", "niloo", "amir_h", "sina", "elnaz", "paria", "maryam_r"],
		created: day(21, "10:00"),
		messages: [
			day(21, "10:05"),
			["arvin", "Welcome to Rivo Updates 👋 New features and fixes show up here first.", { reacts: ["🔥", "❤️", "👍"] }],

			day(13, "19:00"),
			["arvin", "New: time capsules ⏳ Write a message that opens later — a birthday, a reminder, a surprise.", { reacts: ["😍", "🔥"] }],

			day(7, "20:30"),
			["arvin", "New: photos, voice messages and files 📎 Albums too: pick several photos and they arrive together.", { reacts: ["🔥", "🔥", "👏"] }],

			day(2, "20:00"),
			["arvin", "New: groups and channels 🎉 Make a group from the + menu, share its invite link, or start a channel like this one."],

			ago("4h"),
			["arvin", "Smart shuffle 🎧 Music in a chat now learns what you love: the songs you finish come back more, the ones you skip wait, and it tells you why it picked each one.", { reacts: ["😍", "🎧"] }],
		],
	},
	{
		type: "channel",
		title: "ایده‌های طراحی 🎨",
		about: "هر روز یه نکته‌ی کوچیک طراحی رابط کاربری",
		owner: "sara_k",
		admins: ["niloo"],
		members: ["arvin", "negar", "paria", "elnaz"],
		created: day(25, "09:00"),
		signed: true,
		unread: 2,
		messages: [
			day(25, "09:05"),
			["sara_k", "سلام 🌸 اینجا هر روز یه نکته‌ی کوتاه از طراحی رابط کاربری می‌ذارم."],

			day(9, "10:00"),
			["sara_k", "نکته: فاصله بین المان‌ها رو از یه مقیاس ثابت انتخاب کن (۴، ۸، ۱۲، ۱۶...). چشم نظم رو حس می‌کنه حتی اگه نتونه توضیحش بده.", { reacts: ["👌", "❤️"] }],

			day(4, "10:00"),
			["niloo", "نکته: یه رنگ تأکیدی کافیه. وقتی همه چیز رنگیه، هیچ چیز مهم نیست.", { reacts: ["💯"] }],

			day(1, "10:00"),
			["sara_k", "نکته: متن خاکستری روی پس‌زمینه‌ی سفید رو همیشه با یه ابزار کنتراست چک کن. ۴.۵ به ۱ حداقله."],

			ago("1h"),
			["sara_k", "نکته: انیمیشن‌ها باید کوتاه باشن، ۲۰۰ تا ۳۰۰ میلی‌ثانیه. آهسته‌تر از اون، اپ سنگین به نظر می‌رسه."],
		],
	},
	{
		type: "channel",
		title: "تک‌نیوز فارسی",
		about: "خبرهای کوتاه دنیای تکنولوژی، هر روز",
		username: "technews_fa",
		owner: "hamed_r",
		members: ["arvin", "reza_m", "dani_dev", "amir_h", "sina", "kian"],
		created: day(50, "08:00"),
		keeping: { muted: true },
		unread: 3,
		messages: [
			day(50, "08:00"),
			["hamed_r", "سلام! اینجا خبرهای کوتاه تکنولوژی رو می‌ذاریم 📰"],

			day(6, "09:00"),
			["hamed_r", "نسخه‌ی جدید TypeScript منتشر شد، با سرعت بیشتر در بررسی نوع‌ها در پروژه‌های بزرگ."],

			day(3, "09:00"),
			["hamed_r", "PostgreSQL 18 با ورودی/خروجی ناهمگام (async I/O) منتشر شد؛ خوندن از دیسک تو خیلی از کوئری‌ها سریع‌تر شده."],

			day(1, "09:00"),
			["hamed_r", "گوگل از یه مدل جدید برای ترجمه‌ی هم‌زمان گفتار رونمایی کرد."],

			ago("6h"),
			["hamed_r", "یه آسیب‌پذیری مهم در یه کتابخونه‌ی پرکاربرد npm پیدا شده. وابستگی‌هاتون رو به‌روز کنید 🔐"],
			ago("30m"),
			["hamed_r", "اپل تاریخ رویداد بعدی خودش رو اعلام کرد 🍏"],
		],
	},
];
