import { Injectable, NotFoundException, ForbiddenException, BadRequestException, Logger } from '@nestjs/common';
import { NoticeRouter } from '../notifications/notice-router.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PUBLIC_USER } from '../../common/prisma/account-visibility';
import { NotificationsService } from '../notifications/notifications.service';
import { AlertsService } from '../alerts/alerts.service';
import { ReferralsService } from '../referrals/referrals.service';
import { IndexNowService } from '../seo/indexnow.service';
import { RoomFiltersDto } from './dto/room-filters.dto';
import { CreateRoomDto } from './dto/create-room.dto';
import { UserRole } from '@prisma/client';
import { UpdateRoomDto } from './dto/update-room.dto';
import { RelistDto } from './dto/relist.dto';
import { sanitizeText } from '../../common/utils/sanitize.util';
import { parseSearchPhrase, KnownPlace } from './search-phrase';
import { availabilityClause } from './availability';
import {
  PublishedLocation,
  provinceFromSlug,
  publishedFromCounts,
} from './locations';

/**
 * There is no room limit: unlimited listings is the product, not a pause.
 * "Free to list, free to apply" is the whole position against RoomKing,
 * AmaRoom, Gumtree and Facebook, and the only charge Mastande takes is the
 * once-off R149 identity check. See /pricing and Terms §4.
 *
 * FREE_PLAN_ROOM_LIMIT / enforcePlanLimit() stay in the file, unused. They
 * described a two-room cap on a free tier below plans that were deleted along
 * with the Stripe module that was meant to sell them; reintroducing a cap
 * would be a product decision, not a matter of uncommenting this.
 */
// const FREE_PLAN_ROOM_LIMIT = 2;

/** Max photos per room while on the (temporary, unlimited) free tier. */
const MAX_PHOTOS_PER_ROOM = 20;
/** Landlord can undo a mark-as-let within this window. */
const UNDO_LET_WINDOW_MINUTES = 30;

/**
 * The most verified landlords the board's hero stat will count exactly.
 *
 * Above this it reports "200+", which is true, stable, and all a trust signal
 * needs — nobody reads "213 verified landlords" differently from "200+". The
 * number exists to bound the MEMORY that counting costs: see the long note on
 * the groupBy in search(), and docs/PERFORMANCE-BASELINE.md §5c.
 *
 * 200 and not 50: it has to sit far above any realistic search so the figure
 * is exact in practice and the cap is a backstop rather than the normal
 * answer. 200 rows of one id each is on the order of 20 KB; the unbounded
 * version was on the order of 10 MB at 100,000 active rooms.
 */
const VERIFIED_LANDLORD_CAP = 200;

/**
 * The only landlord fields any public room response carries: a name, an
 * avatar, the rating tenants gave them and whether their identity was
 * checked. No email, no phone, no document — POPIA s.10, and the same
 * selection for the board and the detail page so the two cannot drift.
 */
const PUBLIC_LANDLORD = {
  include: {
    landlord: {
      select: {
        id: true,
        fullName: true,
        avatarPath: true,
        landlordProfile: { select: { rating: true, ratingCount: true, idVerified: true } },
      },
    },
  },
} as const;

/**
 * What a tenant is told about the rest of the house, on the detail page only.
 *
 * Four fields and no more. NOT the yard's `name`: that is the landlord's own
 * label for their dashboard — "Ext 7 back rooms", "the Vilakazi place" — and
 * publishing an internal nickname beside a room is how a landlord ends up
 * surprised by their own listing. City and province are already on the room,
 * and the suburb is what the room shows publicly rather than the street, for
 * the tenant's safety.
 *
 * Detail page only, deliberately. The board returns many rooms per request and
 * house rules can run to a paragraph; nobody reads them from a card.
 */
const PUBLIC_ROOM_DETAIL = {
  include: {
    ...PUBLIC_LANDLORD.include,
    property: {
      select: {
        houseRules: true,
        sharedAmenities: true,
        currentHousemates: true,
        housemateProfile: true,
        // Phase 6. Compatibility matters most for a sublet, where somebody is
        // choosing housemates rather than only a room — but a landlord-owned
        // shared house has a household too, so these are shown wherever they
        // have been stated and nowhere they have not (`unstated` renders as
        // nothing, as `housemateProfile` already does).
        householdSchedule: true,
        householdCleanliness: true,
        householdSocial: true,
      },
    },
  },
} as const;


/**
 * Today, at midnight UTC — the key `RoomViewDay` rows are stored under.
 *
 * UTC rather than SAST, matching every other day-grain figure in this codebase
 * (see CalendarService). South Africa is UTC+2 with no daylight saving, so a
 * "day" here runs 02:00 to 02:00 local. A known skew, and the alternative is a
 * timezone per room for a figure read as "this week".
 */
function utcDay(): Date {
  const n = new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()));
}

@Injectable()
export class RoomsService {
  private readonly logger = new Logger(RoomsService.name);

  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private alerts: AlertsService,
    private referrals: ReferralsService,
    private notice: NoticeRouter,
    private indexNow: IndexNowService,
  ) {}

  /** Public notice-board search — only ever returns status = 'active' rooms. */
  async findAll(filters: RoomFiltersDto) {
    const {
      search, roomType, province, city, maxRentCents, minRentCents,
      billsIncluded, couplesAllowed, dssAccepted, guarantorAccepted, petsAllowed, availableNow,
      moveIn, moveInTo,
      listerType, housemateProfile, householdSchedule, householdCleanliness, householdSocial,
      sortBy = 'newest', page = 1, limit = 12,
    } = filters;

    /**
     * The household filters — Phase 6.
     *
     * One nested `property` clause rather than four, because four separate
     * `property: { … }` keys in the same object literal would silently keep only
     * the last one. Prisma would not complain and the board would quietly ignore
     * three of the four filters a person had set.
     *
     * ⚠️ Any of these excludes every listing with no Property and every listing
     * whose household is `unstated` — which is most of them today. That is
     * inherent (an unstated household can neither match nor be ruled out), but
     * it means these controls can take the board from two hundred rooms to five
     * while looking like an ordinary narrowing, so the UI says so next to them.
     */
    const household = {
      ...(housemateProfile && { housemateProfile }),
      ...(householdSchedule && { householdSchedule }),
      ...(householdCleanliness && { householdCleanliness }),
      ...(householdSocial && { householdSocial }),
    };

    /**
     * What the typed phrase actually asked for.
     *
     * ⚠️ An EXPLICIT filter always wins over one read out of the phrase. If
     * somebody typed "rooms in Pretoria" and then set the province select to
     * Western Cape, the select is the later, more deliberate act; silently
     * preferring the phrase would make a control they can see do nothing,
     * which is the defect this repository keeps finding rather than one to
     * add.
     */
    const parsed = search ? parseSearchPhrase(search, await this.knownPlaces()) : null;
    const effectiveCity = city ?? parsed?.city;
    const effectiveProvince = province ?? parsed?.province;
    const effectiveRoomType = roomType ?? parsed?.roomType;

    /**
     * Every remaining word must match SOMETHING — AND of ORs, not one OR.
     *
     * "affordable student" should mean both words, not either: an OR here
     * returns every listing containing "student" even when nothing about it
     * is affordable, which reads as the search ignoring half of what was
     * typed. `city` and `province` are in the OR because they were missing
     * from the old one — that omission is why a search for "Johannesburg"
     * returned 75 of the 100 rooms whose city IS Johannesburg, the 25 it
     * dropped being the Soweto listings.
     */
    const tokenClauses = (parsed?.tokens ?? []).map((t) => ({
      OR: [
        { title: { contains: t, mode: 'insensitive' } },
        { description: { contains: t, mode: 'insensitive' } },
        { locationDisplay: { contains: t, mode: 'insensitive' } },
        { city: { contains: t, mode: 'insensitive' } },
        { province: { contains: t, mode: 'insensitive' } },
      ],
    }));

    const where: any = {
      status: 'active',
      ...(effectiveRoomType && { roomType: effectiveRoomType }),
      ...(effectiveProvince && { province: effectiveProvince }),
      ...(effectiveCity && { city: { contains: effectiveCity, mode: 'insensitive' } }),
      ...(billsIncluded && { billsIncluded: true }),
      ...(couplesAllowed && { couplesAllowed: true }),
      ...(dssAccepted && { dssAccepted: true }),
      ...(guarantorAccepted && { guarantorAccepted: true }),
      ...(petsAllowed && { petsAllowed: true }),
      ...(maxRentCents && { rentCents: { lte: maxRentCents } }),
      ...(minRentCents && { rentCents: { gte: minRentCents } }),
      ...(listerType && { listerType }),
      ...(Object.keys(household).length > 0 && { property: { is: household } }),
      /**
       * When somebody can move in — Phase 10.
       *
       * ⚠️ ONE clause, built once, because `availableNow` and `moveIn` both
       * constrain `availableFrom`. Two keys of the same name in this object
       * literal would silently keep only the last, which is the exact defect
       * the household filters above carry a warning about — a filter that
       * looks set and does nothing.
       *
       * 'Available now' means within a fortnight rather than strictly today:
       * somebody searching on the 25th counts a room free on the 1st as
       * immediate, and a same-day filter returns almost nothing on most days.
       * A date search is stricter and exact, because it was asked for.
       */
      ...(availabilityClause(availableNow, moveIn, moveInTo)),
      ...(tokenClauses.length > 0 && { AND: tokenClauses }),
    };

    const orderBy: any[] = [
      // Reduced visibility for an account with an unresolved post-tenancy
      // report against it (TenancyFlagsService). Ordering, not filtering: a
      // flag is an untested allegation until an admin reads it, so the rooms
      // stay on the board, stay applicable for, and stay findable by a direct
      // link — they simply stop being the first thing a tenant sees. A
      // dismissed flag decrements the count and the ranking returns on the
      // next query.
      //
      // Ahead of isFeatured on purpose: a boost is bought, and letting money
      // buy back the top spot while a deposit complaint is open is exactly
      // the trade this platform should not make.
      { landlord: { openFlagCount: 'asc' } },
      { isFeatured: 'desc' },
      ...(sortBy === 'price_asc' ? [{ rentCents: 'asc' }] : []),
      ...(sortBy === 'price_desc' ? [{ rentCents: 'desc' }] : []),
      ...(sortBy === 'newest' || sortBy === 'featured' ? [{ publishedAt: 'desc' }] : []),
    ];

    const skip = (page - 1) * limit;
    const [data, total, verifiedLandlords] = await Promise.all([
      this.prisma.room.findMany({
        where,
        orderBy,
        skip,
        take: limit,
        // The room card shows the landlord's name, avatar and rating, so the
        // relation is loaded here rather than fetched per card by the client.
        ...PUBLIC_LANDLORD,
      }),
      this.prisma.room.count({ where }),
      /**
       * Landlords who have actually passed an identity check AND have a room
       * matching this search. Counted here, on the server, for two reasons.
       *
       * The hero stat said "verified landlords" and was computed in the browser
       * as `new Set(loadedRooms.map(r => r.landlordId)).size` — distinct
       * landlords among the rooms on screen. That was wrong twice over: it
       * never looked at whether anyone was verified, so an unverified landlord
       * counted as verified; and it counted only the CURRENT PAGE, so the
       * number of "verified landlords" grew as a visitor scrolled. A trust
       * figure that is both false and unstable is worse than no figure.
       *
       * ── Why this is a groupBy with a LIMIT, and not `distinct` ──────────
       *
       * 🔴 It used to be `findMany({ select: { landlordId }, distinct })`, and
       * the comment here used to say "`distinct` on landlordId rather than a
       * groupBy: the question is how many people, not how many rooms". The
       * intent was right and the mechanism was not: Prisma applies `distinct`
       * in the CLIENT, not in SQL. The statement it emitted carried no
       * DISTINCT and selected `rooms.id` as well, so **every row matching the
       * search crossed the wire and landed in the heap** to be reduced by
       * JavaScript afterwards.
       *
       * Which made this the most expensive statement on the board. A page of
       * twelve rooms is paginated; this was not, and it runs on the UNFILTERED
       * board too, because the default `where` is just `status: 'active'`.
       * Measured at 100,000 active rooms: 110 ms on an unfiltered board and
       * 189 ms on a one-word search, the largest single cost in the request,
       * and on the order of 10 MB of heap PER IN-FLIGHT REQUEST. On a 512 MB
       * free instance with one replica and no scaling, a few dozen
       * simultaneous visitors is an out-of-memory kill — a restart and a cold
       * start for everybody — rather than a slow page.
       * See docs/PERFORMANCE-BASELINE.md §2g and §5c.
       *
       * `groupBy` emits a real `GROUP BY`, so Postgres does the
       * de-duplication and returns one row per landlord instead of one per
       * room. `take` then bounds what comes back at all. The heap cost stops
       * depending on how full the board is.
       *
       * ── What this does NOT change, deliberately ─────────────────────────
       *
       * The `where` is still spread from the SAME object the listing and the
       * count use. That is the whole reason this is not hand-written SQL with
       * a `COUNT(DISTINCT …)`, which would be O(1) instead of O(cap): the
       * filter has fifteen optional clauses including nested relations and
       * date logic, and restating it in SQL would make two sources of truth
       * for one question. The day they drift, this figure starts counting
       * landlords whose rooms are not on the board — which is the dishonesty
       * the whole comment above exists to prevent. O(cap) is small enough.
       *
       * It still asks about VERIFIED landlords only, and still asks across the
       * WHOLE result set rather than the current page. Both of the original
       * defects stay fixed.
       */
      this.prisma.room
        .groupBy({
          by: ['landlordId'],
          where: { ...where, landlord: { landlordProfile: { idVerified: true } } },
          // Prisma requires an orderBy once `take` is present, and refuses one
          // naming a field outside `by` — without this it injects `id` and
          // fails with "Every field used for orderBy must be included in the
          // by-arguments". It costs nothing: the GROUP BY is already sorted.
          orderBy: { landlordId: 'asc' },
          // One MORE than the cap, so the answer distinguishes "exactly the
          // cap" from "more than the cap" without a second query.
          take: VERIFIED_LANDLORD_CAP + 1,
        })
        .then((rows) => rows.length),
    ]);

    /**
     * What to offer when a phrase was understood but matched nothing.
     *
     * "Affordable student accommodation in Gauteng" parses to province
     * Gauteng plus the words "affordable" and "student", and every word has
     * to match, so it returns 0 against a board holding 383 Gauteng rooms.
     * The AND is right — an OR would return every Gauteng room and call it a
     * match for "affordable" — but a dead end is the wrong thing to show when
     * the location half of the question was understood perfectly well.
     *
     * So when the strict query is empty and the phrase named a place or a
     * room type, the looser count comes back too and the UI can say what
     * dropping the describing words would find. Only computed on an empty
     * result, so an ordinary search still costs what it did.
     *
     * ⚠️ A COUNT, never substituted rows. Quietly widening the search and
     * presenting the result as a match for what was typed is how a board
     * teaches people its search is lying to them.
     */
    let broaden: { total: number; droppedTokens: string[] } | undefined;
    if (total === 0 && parsed && tokenClauses.length > 0 && (effectiveCity || effectiveProvince || effectiveRoomType)) {
      const { AND: _dropped, ...withoutTokens } = where;
      broaden = {
        total: await this.prisma.room.count({ where: withoutTokens }),
        droppedTokens: parsed.tokens,
      };
    }

    return {
      data, total, page, limit,
      hasMore: skip + data.length < total,
      /**
       * Capped, and the cap is reported rather than hidden.
       *
       * A number silently clamped to 200 would be a lie at 201. The flag lets
       * the hero stat render "200+", which is a true statement, stays the same
       * for the same search, and needs no new translation in any of the eleven
       * languages because the number is rendered separately from the label.
       */
      verifiedLandlords: Math.min(verifiedLandlords, VERIFIED_LANDLORD_CAP),
      verifiedLandlordsCapped: verifiedLandlords > VERIFIED_LANDLORD_CAP,
      /**
       * How the phrase was read, so the results page can say so. A person who
       * typed "rooms to rent in Springs" and sees "Springs" as a removable
       * chip can tell what the board did with their words; a page that just
       * shows results leaves them guessing whether it understood.
       */
      ...(parsed && {
        search: {
          phrase: search,
          city: effectiveCity ?? null,
          province: effectiveProvince ?? null,
          roomType: effectiveRoomType ?? null,
          tokens: parsed.tokens,
          ...(broaden && { broaden }),
        },
      }),
    };
  }

  /**
   * @param viewerId  when the viewer is the owner, the view is not counted —
   *                  a landlord checking their own listing should not inflate
   *                  the number they use to judge how it is performing.
   */
  async findOne(id: string, viewerId?: string) {
    // With the landlord, same fields as the list. Without it, the detail page
    // could not show whether the person letting the room had been verified —
    // the one place a tenant decides whether to trust a stranger with their
    // deposit — and the aggregateRating in that page's JSON-LD was silently
    // dropped on every room, because the data it reads was never sent.
    const room = await this.prisma.room.findUnique({ where: { id }, ...PUBLIC_ROOM_DETAIL });
    if (!room) throw new NotFoundException(`Room ${id} not found`);

    const isOwner = viewerId === room.landlordId;

    // A removed listing must not be retrievable by id. It was still returning
    // 200 to anyone holding the id, so a tenant's saved room kept rendering
    // normally after the landlord took it down. Owners keep access, because
    // they can relist it.
    if (room.status === 'deleted' && !isOwner) {
      throw new NotFoundException(`Room ${id} not found`);
    }

    // A draft has never been public.
    if (room.status === 'draft' && !isOwner) {
      throw new NotFoundException(`Room ${id} not found`);
    }

    /**
     * 🔴 The listing of a landlord the public should not see.
     *
     * `PUBLIC_USER` exists because this rule was written three times and the
     * copies disagreed; its own doc names the three things that must go dark
     * when an account is paused, suspended or ended — "their public page,
     * their storefront and their rooms". The storefront read and the sitemap
     * apply it. This route, the only public read of a single room, never did.
     *
     * Measured rather than assumed: with a landlord suspended by an admin,
     * the board returned 0 rooms and the sitemap dropped both the room and
     * the storefront (which answered 404) — and GET /api/rooms/:id answered
     * 200 to an anonymous caller with the full listing, the landlord's name,
     * their avatar, their rating and their verification badge. Those three
     * surfaces hold only because suspending or deactivating an account pauses
     * every `active` room, so they filter on `status` and never had to ask
     * about the person. That is the incidental kind of correctness this
     * constant was introduced to replace.
     *
     * It is the link that matters: a room reaches people on WhatsApp, so the
     * URL is exactly what outlives the board. A suspension for a suspected
     * scam took the listing off the board and left it live where the link
     * pointed.
     *
     * A primary-key lookup, and only for a non-owner — the owner must keep
     * reaching their own room while their account is paused, or reactivating
     * would be a trapdoor.
     *
     * ⚠️ This route carries `Cache-Control: public, s-maxage=300`, so a page
     * already at the CDN edge can outlive the suspension by up to five
     * minutes. Named rather than fixed: shortening the cache on the busiest
     * public route is a separate decision.
     */
    if (!isOwner) {
      const visible = await this.prisma.user.findFirst({
        where: { id: room.landlordId, ...PUBLIC_USER },
        select: { id: true },
      });
      if (!visible) throw new NotFoundException(`Room ${id} not found`);
    }

    if (!isOwner) {
      /**
       * Two counters, and both are needed — Phase 7d.
       *
       * `viewCount` is the lifetime figure and stays as it was. `RoomViewDay`
       * is the one the dashboard reads, because a number that only ever goes
       * up cannot answer "is anybody looking at my room NOW", which is the
       * question a landlord with a room that has not let is actually asking.
       *
       * Fire-and-forget, as the lifetime counter already was: a failed count
       * must never stop somebody seeing a room. Written together so the two
       * cannot drift by a different set of conditions later.
       */
      this.prisma.room.update({ where: { id }, data: { viewCount: { increment: 1 } } }).catch(() => {});
      this.prisma.roomViewDay
        .upsert({
          where: { roomId_day: { roomId: id, day: utcDay() } },
          create: { roomId: id, day: utcDay(), count: 1 },
          update: { count: { increment: 1 } },
        })
        .catch(() => {});
    }
    return room;
  }

  async create(dto: CreateRoomDto, lister: { id: string; role: UserRole }) {
    // Billing paused — no per-landlord room-count limit while on the
    // temporary unlimited free tier. See file header comment.
    const { household, listerType, propertyId: requestedPropertyId, ...room } = dto;

    /**
     * A tenant account can only ever hold a sublet listing — Phase 6, Option A.
     *
     * Overridden rather than refused. A client that omits the field, or sends
     * the default, is not attacking anything and should not get an error about
     * a concept it never mentioned; and the one thing that must not happen is a
     * tenant account holding a listing that presents as an owner's. An owner
     * listing can only come from an account whose role says owner.
     *
     * ADMIN is left as whatever was asked for: an admin creating a listing is
     * doing it on somebody's behalf in a support capacity, and silently
     * relabelling it would hide what they did.
     */
    const resolvedListerType =
      lister.role === 'TENANT' ? 'sublessor' : (listerType ?? 'owner_landlord');

    /**
     * The property this room is grouped under — Phase 7b.
     *
     * An explicit choice from the wizard's picker wins, and is checked against
     * the caller's own properties: a stranger's id is a refusal rather than a
     * silent ignore, because a landlord told "saved" while their room went
     * somewhere else would never find out.
     *
     * Without one, a sublet listing may still get a property created for it to
     * hold the household facts (see householdProperty) — an owner listing gets
     * nothing, because an owner groups rooms deliberately and must not have a
     * property appear behind their back.
     */
    // Declared without an initialiser on purpose: both branches below assign
    // it, so a `= null` here is a value nothing can read, and eslint's
    // no-useless-assignment says so.
    let propertyId: string | null;
    if (requestedPropertyId) {
      const own = await this.prisma.property.findFirst({
        where: { id: requestedPropertyId, landlordId: lister.id },
        select: { id: true },
      });
      if (!own) throw new BadRequestException('That is not one of your properties.');
      propertyId = own.id;
      // The household block, when one came with it, belongs to that property
      // rather than to a new one keyed on the location text.
      if (household) await this.updateHousehold(own.id, household);
    } else {
      propertyId = await this.householdProperty(lister.id, resolvedListerType, {
        locationDisplay: room.locationDisplay,
        city: room.city,
        province: room.province,
      }, household);
    }

    return this.prisma.room.create({
      data: {
        ...room,
        listerType: resolvedListerType,
        ...(propertyId ? { propertyId } : {}),
        title: sanitizeText(room.title),
        description: room.description ? sanitizeText(room.description) : room.description,
        availableFrom: new Date(room.availableFrom),
        landlordId: lister.id,
        status: 'draft',
      },
    });
  }

  /**
   * The Property that holds this listing's household facts — Phase 6.
   *
   * Household facts live on Property, not Room, and that decision predates this
   * phase: four rooms at one address share one kitchen, one set of rules and one
   * group of housemates, and held per room a lister types them four times and
   * the copies drift in front of tenants deciding where to live.
   *
   * A sub-lessor, though, has no yard screen and must not be made to create one
   * before they can list a room. So the Property is created for them, from the
   * listing, and they never see the word.
   *
   * ⚠️ Rooms are grouped by `locationDisplay`, which is a HEURISTIC and not an
   * identity. Two rooms a sub-lessor describes as "Observatory, Cape Town" are
   * assumed to be the same house; if they are not, the household facts of the
   * second overwrite the first. That is the right trade for the common case —
   * one person subletting rooms in the one place they live — and it is written
   * down here rather than left to be discovered. If sub-lessors with two houses
   * turn out to be common, this wants a real address on Room, which is a
   * migration rather than a tweak.
   *
   * Returns null when there is nothing to store and no grouping to do, so an
   * owner-let listing with no household block behaves exactly as it did before.
   */
  private async householdProperty(
    listerId: string,
    listerType: 'owner_landlord' | 'sublessor',
    place: { locationDisplay: string; city: string; province: string },
    household?: CreateRoomDto['household'],
  ): Promise<string | null> {
    const hasHousehold = household && Object.values(household).some((v) => v !== undefined);
    if (!hasHousehold) return null;
    // An owner's listing can carry household facts too, but it is grouped by
    // the yard the landlord chose — never auto-grouped behind their back.
    if (listerType !== 'sublessor') return null;

    const name = place.locationDisplay.slice(0, 120);
    const existing = await this.prisma.property.findFirst({
      where: { landlordId: listerId, name },
      select: { id: true },
    });

    if (existing) {
      await this.updateHousehold(existing.id, household);
      return existing.id;
    }
    const created = await this.prisma.property.create({
      data: {
        landlordId: listerId,
        name,
        city: place.city,
        province: place.province,
        sharedAmenities: [],
        ...this.householdData(household),
      },
      select: { id: true },
    });
    return created.id;
  }

  /**
   * The household block, as Property columns.
   *
   * One copy, used by both paths that can receive it — the auto-created
   * property for a sublet and an explicitly chosen one from the wizard's
   * picker. It was two copies for about ten minutes, which in this codebase is
   * how long it takes for somebody to add a field to one of them.
   *
   * Every key is omitted unless it was sent: a partial update must not clear
   * what the landlord set on another screen.
   */
  private householdData(household: NonNullable<CreateRoomDto['household']>) {
    return {
      ...(household.housemateProfile ? { housemateProfile: household.housemateProfile } : {}),
      ...(household.householdSchedule ? { householdSchedule: household.householdSchedule } : {}),
      ...(household.householdCleanliness ? { householdCleanliness: household.householdCleanliness } : {}),
      ...(household.householdSocial ? { householdSocial: household.householdSocial } : {}),
      ...(household.currentHousemates !== undefined ? { currentHousemates: household.currentHousemates } : {}),
      ...(household.houseRules !== undefined
        ? { houseRules: household.houseRules ? sanitizeText(household.houseRules) : null }
        : {}),
    };
  }

  private updateHousehold(propertyId: string, household: NonNullable<CreateRoomDto['household']>) {
    return this.prisma.property.update({
      where: { id: propertyId },
      data: this.householdData(household),
    });
  }

  async update(id: string, dto: UpdateRoomDto, landlordId: string) {
    const before = await this.assertOwner(id, landlordId);
    this.assertPhotoLimit(dto.imagePaths);

    /**
     * The household block and `listerType` are pulled out before the spread.
     *
     * `listerType` is not editable at all after creation: flipping an owner
     * listing to a sublet, or back, would change what every applicant who
     * already applied was told about who they are dealing with. Someone who
     * picked the wrong one creates the listing again — a draft costs nothing.
     */
    const { household, listerType: _ignored, ...roomDto } = dto;
    if (household) {
      await this.householdProperty(
        landlordId,
        before.listerType,
        {
          locationDisplay: roomDto.locationDisplay ?? before.locationDisplay,
          city: roomDto.city ?? before.city,
          province: roomDto.province ?? before.province,
        },
        household,
      );
    }

    // Someone with an open application has effectively made an offer at the
    // old rent. Changing it silently means they could be accepted into a
    // tenancy they never agreed to.
    if (
      dto.rentCents !== undefined &&
      dto.rentCents !== before.rentCents &&
      before.status === 'active'
    ) {
      this.notifyRentChange(id, before.rentCents, dto.rentCents).catch(() => {});
    }

    return this.prisma.room.update({
      where: { id },
      data: {
        ...roomDto,
        ...(roomDto.title && { title: sanitizeText(roomDto.title) }),
        ...(roomDto.description && { description: sanitizeText(roomDto.description) }),
        ...(roomDto.availableFrom && { availableFrom: new Date(roomDto.availableFrom) }),
      },
    });
  }

  /** Photo cap — the free tier's stated limit is 20 photos per room. Defense in depth alongside the frontend's own cap in PhotoUpload. */
  private assertPhotoLimit(imagePaths: string[] | undefined) {
    if (imagePaths && imagePaths.length > MAX_PHOTOS_PER_ROOM - 1) {
      // -1 because heroImagePath is stored separately from imagePaths (the
      // gallery) — together they must not exceed MAX_PHOTOS_PER_ROOM.
      throw new BadRequestException(`A room can have at most ${MAX_PHOTOS_PER_ROOM} photos (1 cover + ${MAX_PHOTOS_PER_ROOM - 1} gallery).`);
    }
  }

  /** Publish a draft — requires a cover photo and a real description first. */
  async publish(id: string, landlordId: string) {
    const room = await this.assertOwner(id, landlordId);
    if (!room.heroImagePath) throw new BadRequestException('A cover photo is required before publishing');
    if (!room.description || room.description.length < 50) {
      throw new BadRequestException('Description must be at least 50 characters');
    }
    const published = await this.prisma.room.update({
      where: { id },
      data: { status: 'active', publishedAt: new Date() },
    });

    // Fire-and-forget: alerting tenants must never block or fail a publish.
    this.alerts.notifyMatchingTenants(id).catch(() => {});

    // Publishing is what makes a referred landlord worth referring — a signup
    // alone proves nothing.
    this.referrals.qualify(room.landlordId, 'published_room').catch(() => {});

    // Tell the IndexNow search engines a new room URL exists. Dormant unless
    // INDEXNOW_KEY is set, and never throws — same fire-and-forget as above.
    this.indexNow.submitRoom(id).catch(() => {});

    return published;
  }

  /**
   * Reserved: a tenant is lined up but nothing is signed.
   *
   * The room stays visible so the landlord keeps a fallback if the deal falls
   * through, but it no longer accepts new applications and the board shows a
   * Reserved badge. Existing applicants are left open deliberately — that is
   * the fallback.
   */
  async markReserved(id: string, landlordId: string) {
    const room = await this.assertOwner(id, landlordId);
    if (room.status !== 'active') {
      throw new BadRequestException(`Only an active room can be reserved (this one is ${room.status})`);
    }
    /**
     * ⚠️ Conditional on the status the check above names — §95's shape.
     *
     * These transitions are landlord-only, but the landlord is not the only
     * writer: `accept` claims a room to `let`, and `cancel` puts it back to
     * `active`. The check was a read, so a landlord pausing a room while an
     * applicant is being accepted left the room `paused` with a live tenancy
     * on it — a status contradicting the letting it belongs to.
     */
    return this.claimRoomStatus(id, 'active', { status: 'reserved' },
      `Only an active room can be reserved`);
  }

  /**
   * Resume a paused listing.
   *
   * Deliberately NOT relist. Relisting archives every open application and
   * starts a new cycle, which is right when a tenancy has ended — and exactly
   * wrong here, since the whole point of pausing is that applications survive.
   */
  async unpause(id: string, landlordId: string) {
    const room = await this.assertOwner(id, landlordId);
    if (room.status !== 'paused') {
      throw new BadRequestException('This room is not paused');
    }
    /**
     * ⚠️ Conditional on the status the check above names — §95's shape.
     *
     * These transitions are landlord-only, but the landlord is not the only
     * writer: `accept` claims a room to `let`, and `cancel` puts it back to
     * `active`. The check was a read, so a landlord pausing a room while an
     * applicant is being accepted left the room `paused` with a live tenancy
     * on it — a status contradicting the letting it belongs to.
     */
    return this.claimRoomStatus(id, 'paused', { status: 'active' }, 'This room is not paused');
  }

  /** Reserved → active, when a prospective tenant falls through. */
  async unreserve(id: string, landlordId: string) {
    const room = await this.assertOwner(id, landlordId);
    if (room.status !== 'reserved') {
      throw new BadRequestException('This room is not reserved');
    }
    /**
     * ⚠️ Conditional on the status the check above names — §95's shape.
     *
     * These transitions are landlord-only, but the landlord is not the only
     * writer: `accept` claims a room to `let`, and `cancel` puts it back to
     * `active`. The check was a read, so a landlord pausing a room while an
     * applicant is being accepted left the room `paused` with a live tenancy
     * on it — a status contradicting the letting it belongs to.
     */
    return this.claimRoomStatus(id, 'reserved', { status: 'active' }, 'This room is not reserved');
  }

  /**
   * Pause: off the board temporarily, without closing anyone's application.
   *
   * Previously a landlord who needed to stop enquiries for a week had only
   * 'mark as let', which closes and emails every applicant — a destructive
   * action used for a non-destructive reason.
   */
  async pause(id: string, landlordId: string) {
    const room = await this.assertOwner(id, landlordId);
    if (room.status !== 'active' && room.status !== 'reserved') {
      throw new BadRequestException(`Cannot pause a ${room.status} room`);
    }
    /**
     * ⚠️ Conditional on the status the check above names — §95's shape.
     *
     * These transitions are landlord-only, but the landlord is not the only
     * writer: `accept` claims a room to `let`, and `cancel` puts it back to
     * `active`. The check was a read, so a landlord pausing a room while an
     * applicant is being accepted left the room `paused` with a live tenancy
     * on it — a status contradicting the letting it belongs to.
     */
    return this.claimRoomStatus(id, ['active', 'reserved'], { status: 'paused' },
      'That room can no longer be paused');
  }

  /**
   * Soft-delete a published room. Kept as a row rather than removed because
   * applications and messages reference it, and the privacy policy commits to
   * retaining application records for 2 years after outcome.
   */
  /**
   * Permanently deletes a listing, row and all.
   *
   * Only when nothing depends on it. A room that has had applications carries
   * other people's records: their cover notes, the messages between them, and
   * the tenancy if it went that far. Deleting the room cascades all of that
   * away, and those are not the landlord's to erase — the privacy policy
   * commits to keeping applications for two years after outcome, and a tenant
   * in a deposit dispute may need the history.
   *
   * So: no applications ever, hard delete. Otherwise soft delete, which takes
   * it off the board and tells the applicants, and keeps the record.
   */
  async hardDelete(id: string, landlordId: string) {
    const room = await this.assertOwner(id, landlordId);

    const applicationCount = await this.prisma.application.count({ where: { roomId: id } });
    if (applicationCount > 0) {
      throw new BadRequestException(
        `This listing has had ${applicationCount} application${applicationCount === 1 ? '' : 's'}, ` +
        'so it cannot be deleted outright — those records belong to the tenants too. ' +
        'Removing it takes it off the board and tells anyone still waiting.',
      );
    }

    // Saved-room entries are ours to clear: they are just a bookmark.
    await this.prisma.savedRoom.deleteMany({ where: { roomId: id } });
    await this.prisma.room.delete({ where: { id } });

    this.logger.log(`Room ${id} permanently deleted by landlord ${landlordId}`);
    return { deleted: true, id, title: room.title };
  }

  async softDelete(id: string, landlordId: string) {
    const room = await this.assertOwner(id, landlordId);
    if (room.status === 'draft') {
      throw new BadRequestException('Use discard for drafts — they are removed outright');
    }

    const stillOpen = await this.prisma.application.findMany({
      where: { roomId: id, cycle: room.relistCount, archivedAt: null, status: { in: ['pending', 'viewed', 'shortlisted'] } },
      include: { tenant: { select: { id: true, email: true, fullName: true, phone: true, phoneVerified: true } } },
    });

    const [, updated] = await this.prisma.$transaction([
      this.prisma.application.updateMany({
        where: { id: { in: stillOpen.map((a) => a.id) } },
        data: { status: 'rejected', decidedAt: new Date(), archivedAt: new Date() },
      }),
      this.prisma.room.update({ where: { id }, data: { status: 'deleted' } }),
    ]);

    this.notifySavers(id, 'removed').catch(() => {});

    for (const application of stillOpen) {
      // Through the router, so a tenant with no email still learns the room is
      // gone rather than waiting on a reply that will never come.
      this.notice
        .deliver(application.tenant, {
          kind: 'room_unavailable',
          title: `"${room.title}" is no longer available`,
          body: 'Your application for it has closed. There are other rooms nearby.',
          link: '/tenant/dashboard',
        }, (email) => this.notifications.sendRoomUnavailableEmail(email, {
          tenantName: application.tenant.fullName,
          roomTitle: room.title,
        }))
        .catch(() => {});
    }

    return updated;
  }

  /** Removes the room from the public board and archives it for the landlord. */
  async markLet(id: string, landlordId: string) {
    const room = await this.assertOwner(id, landlordId);
    if (room.status !== 'active' && room.status !== 'reserved') {
      throw new BadRequestException(`Cannot mark a ${room.status} room as let`);
    }
    // Close out everyone still waiting. Without this their applications stay
    // 'pending' forever on a room that is no longer available — the tenant is
    // left refreshing a dashboard for a decision that will never come.
    const stillOpen = await this.prisma.application.findMany({
      where: {
        roomId: id,
        cycle: room.relistCount,
        archivedAt: null,
        status: { in: ['pending', 'viewed', 'shortlisted'] },
      },
      include: { tenant: { select: { id: true, email: true, fullName: true, phone: true, phoneVerified: true } } },
    });

    const [, updated] = await this.prisma.$transaction([
      this.prisma.application.updateMany({
        where: { id: { in: stillOpen.map((a) => a.id) } },
        data: { status: 'rejected', decidedAt: new Date(), archivedAt: new Date() },
      }),
      this.prisma.room.update({ where: { id }, data: { status: 'let', letAt: new Date() } }),
    ]);

    this.notifySavers(id, 'let').catch(() => {});

    // Best-effort: a failed email must not roll back the letting.
    for (const application of stillOpen) {
      // Through the router, so a tenant with no email still learns the room is
      // gone rather than waiting on a reply that will never come.
      this.notice
        .deliver(application.tenant, {
          kind: 'room_unavailable',
          title: `"${room.title}" is no longer available`,
          body: 'Your application for it has closed. There are other rooms nearby.',
          link: '/tenant/dashboard',
        }, (email) => this.notifications.sendRoomUnavailableEmail(email, {
          tenantName: application.tenant.fullName,
          roomTitle: room.title,
        }))
        .catch(() => {});
    }

    return updated;
  }

  /** 30-minute undo window after markLet(). */
  async undoLet(id: string, landlordId: string) {
    const room = await this.assertOwner(id, landlordId);
    if (room.status !== 'let') throw new BadRequestException('This room has not been marked as let');

    const minutesSince = (Date.now() - (room.letAt?.getTime() ?? 0)) / 60000;
    if (minutesSince > UNDO_LET_WINDOW_MINUTES) {
      throw new BadRequestException(`Undo window has expired (${UNDO_LET_WINDOW_MINUTES} min). Please relist instead.`);
    }
    /**
     * ⚠️ Conditional on the status the check above names — §95's shape.
     *
     * These transitions are landlord-only, but the landlord is not the only
     * writer: `accept` claims a room to `let`, and `cancel` puts it back to
     * `active`. The check was a read, so a landlord pausing a room while an
     * applicant is being accepted left the room `paused` with a live tenancy
     * on it — a status contradicting the letting it belongs to.
     */
    return this.claimRoomStatus(id, 'let', { status: 'active', letAt: null },
      'This room has not been marked as let');
  }

  /** One-click relist — restores an archived room to active, preserving all details. */
  async relist(id: string, dto: RelistDto, landlordId: string) {
    const room = await this.assertOwner(id, landlordId);
    if (!['let', 'paused', 'deleted'].includes(room.status)) {
      throw new BadRequestException('Only let, paused or removed rooms can be relisted');
    }

    /**
     * ⚠️ Not while somebody is recorded as living there.
     *
     * This was missing, and the consequence was not subtle: the status check
     * above passes for a `let` room, so a landlord could relist a room with an
     * ACTIVE tenancy on it. Measured — the room went back to `active`, onto
     * the PUBLIC BOARD, with the tenancy untouched. Three things follow:
     *
     *   · tenants apply for a room somebody else is living in, which is
     *     `ReportReason.already_let` — the product generating the exact
     *     complaint its own report enum exists for;
     *   · `relist()` archives every open application and increments
     *     `relistCount` on the way past, so the damage is not undoable by
     *     setting the status back;
     *   · the empty-room task added in Phase E cannot see it, because that
     *     asks for rooms still marked `let` and this one is now `active`.
     *
     * And the landlord was POINTED here. Their inbox says "X is leaving — get
     * the room back on the board" with this as the action, so the product
     * suggested the step that put it into an inconsistent state.
     *
     * The fix is not to block them. It is to name the step they have skipped:
     * the move-out is a record of fact, and this platform does not infer one
     * from a date (see LeaseService.upcoming on why the notice countdown is
     * computed and never written). So the guard says whose move-out is
     * missing and where to record it.
     *
     * `pending` counts too. An accepted applicant who has not moved in yet is
     * somebody expecting this room, and relisting it out from under them
     * without cancelling is the same defect wearing a different hat.
     */
    const live = await this.prisma.tenancy.findFirst({
      where: { roomId: id, status: { in: ['pending', 'active'] } },
      select: { status: true, tenant: { select: { fullName: true } } },
    });
    if (live) {
      const who = live.tenant?.fullName ?? 'Somebody';
      throw new BadRequestException(
        live.status === 'active'
          ? `${who} is still recorded as living in this room. Record the move-out first — ` +
            'then it can go back on the board.'
          : `${who} has been accepted for this room and has not moved in yet. ` +
            'Confirm the move-in, or mark it as fallen through, before relisting.',
      );
    }
    // Billing paused — no plan-limit check here either. See file header comment.

    // Close out the previous cycle before starting a new one. Without this the
    // old applicants reappear on the dashboard as if they were new, and an
    // already-accepted application keeps the room looking let.
    const [, updated] = await this.prisma.$transaction([
      this.prisma.application.updateMany({
        where: { roomId: id, archivedAt: null },
        data: { archivedAt: new Date() },
      }),
      this.prisma.room.update({
        where: { id },
        data: {
          status: 'active',
          rentCents: dto.rentCents ?? room.rentCents,
          availableFrom: dto.availableFrom ? new Date(dto.availableFrom) : room.availableFrom,
          publishedAt: new Date(),
          letAt: null,
          relistCount: { increment: 1 },
          // Counter tracks the current cycle, matching the applicant list.
          applicationCount: 0,
        },
      }),
    ]);

    // A relisted room is new to anyone who was not watching last time.
    this.alerts.notifyMatchingTenants(id).catch(() => {});

    return updated;
  }

  /**
   * Everything the landlord is still working on.
   *
   * 'paused' belongs here rather than in archived: the room is off the board
   * but not finished with. It was in neither query, so pausing a listing made
   * it vanish from the dashboard entirely and there was no way to resume it.
   */
  async getLandlordRooms(landlordId: string) {
    const rooms = await this.prisma.room.findMany({
      where: { landlordId, status: { in: ['active', 'reserved', 'paused', 'draft'] } },
      orderBy: { publishedAt: 'desc' },
    });

    /**
     * Views over the last seven days, per room — Phase 7d.
     *
     * One grouped query for the whole list rather than a count per room: a
     * landlord with six rooms would otherwise cost six round trips for a
     * sentence on the dashboard.
     *
     * Seven days INCLUDING today, so the window is "this week" in the sense a
     * person means it — the last seven days, not since Monday, which would read
     * as "nobody is looking" every Monday morning.
     */
    const since = new Date(Date.UTC(
      new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate(),
    ));
    since.setUTCDate(since.getUTCDate() - 6);

    const grouped = rooms.length
      ? await this.prisma.roomViewDay.groupBy({
          by: ['roomId'],
          where: { roomId: { in: rooms.map((r) => r.id) }, day: { gte: since } },
          _sum: { count: true },
        })
      : [];
    const recent = new Map(grouped.map((g) => [g.roomId, g._sum.count ?? 0]));

    // Zero rather than undefined for a room nobody has opened: the dashboard
    // has a sentence for "nobody has looked at it this week", and it cannot
    // tell that from "we did not find out" unless the field is always present.
    return rooms.map((r) => ({ ...r, viewsLast7Days: recent.get(r.id) ?? 0 }));
  }

  /**
   * Finished with, but relistable: let, or removed. A removed listing was
   * previously unreachable from anywhere in the dashboard.
   */
  getArchivedRooms(landlordId: string) {
    return this.prisma.room.findMany({
      where: { landlordId, status: { in: ['let', 'deleted'] } },
      // updatedAt rather than letAt, which is null on a removed room and would
      // sort those to the end regardless of when they were removed.
      orderBy: { updatedAt: 'desc' },
      take: 20,
    });
  }

  /**
   * Permanently removes a draft. Only drafts can be discarded: a room that has
   * ever been published may have applications and messages attached to it, so
   * those are archived via markLet instead of deleted.
   */
  async discardDraft(id: string, landlordId: string) {
    const room = await this.assertOwner(id, landlordId);
    if (room.status !== 'draft') {
      throw new BadRequestException(
        'Only drafts can be discarded. Published rooms should be marked as let so their applications are preserved.',
      );
    }
    /**
     * 🔴 Conditional, because this one DELETES — and the delete cascades to
     * every application on the room.
     *
     * The check above is the only thing standing between "discard my draft"
     * and "destroy a published listing and its applicants", and it was a read.
     * A landlord publishing in one tab while discarding in another, or the
     * publish request simply landing first, meant `delete` ran on a room that
     * was no longer a draft. There is no undo for that: the room and its
     * applications are gone.
     *
     * `deleteMany` carrying the status refuses instead.
     */
    const removed = await this.prisma.room.deleteMany({ where: { id, status: 'draft' } });
    if (removed.count === 0) {
      throw new BadRequestException(
        'That room is no longer a draft — it was published while you were discarding it. '
        + 'Mark it as let if you want it off the board, so its applications are preserved.',
      );
    }
    return { deleted: true, id };
  }

  /**
   * Replaces a room's gallery. The first path is the cover image.
   *
   * Works on active listings, not just drafts — a landlord needs to swap a
   * poor photo or add one without taking the room off the board. Publishing
   * requires a cover image, so an active room may not be left with none.
   */
  async updatePhotos(id: string, paths: string[], landlordId: string) {
    const room = await this.assertOwner(id, landlordId);

    if (room.status !== 'draft' && paths.length === 0) {
      throw new BadRequestException(
        'A published room must keep at least one photo. Mark it as let if you want it off the board.',
      );
    }

    /**
     * ⚠️ Conditional on the status the check above read.
     *
     * "A published room must keep at least one photo" is enforced from
     * `room.status`, and that was a read. Clearing the gallery on a draft
     * while it is being published left a PUBLISHED room with no cover image —
     * the state the guard exists to prevent, by a route it cannot see.
     */
    const claimed = await this.prisma.room.updateMany({
      where: { id, status: room.status },
      data: {
        heroImagePath: paths[0] ?? null,
        imagePaths: paths.slice(1),
      },
    });
    if (claimed.count === 0) {
      throw new BadRequestException(
        'That room changed while you were editing its photos. Open it again and try once more.',
      );
    }
    return this.prisma.room.findUniqueOrThrow({ where: { id } });
  }

  /**
   * The places that actually have live listings, for reading a phrase.
   *
   * Drawn from the board rather than a gazetteer, for the same reason
   * suggestLocations() is: a static list of South African towns would let
   * "rooms in Bloemfontein" be parsed as a city filter and return nothing,
   * when treating "bloemfontein" as an ordinary word at least matches a
   * description that mentions it.
   *
   * ⚠️ Cached for five minutes, in memory, per instance. The cost of that is
   * exact and worth stating: a city whose FIRST listing was published less
   * than five minutes ago is not yet recognised as a place, so a search
   * naming it falls back to token matching — which still finds it through
   * `city` in the token OR. It degrades to the old behaviour rather than to
   * nothing, which is why a stale cache here is acceptable and a stale cache
   * on, say, listing status would not be.
   */
  private placesCache: { at: number; places: KnownPlace[] } | null = null;

  private async knownPlaces(): Promise<KnownPlace[]> {
    const FIVE_MINUTES = 5 * 60 * 1000;
    if (this.placesCache && Date.now() - this.placesCache.at < FIVE_MINUTES) {
      return this.placesCache.places;
    }
    const rows = await this.prisma.room.groupBy({
      by: ['city', 'province'],
      where: { status: 'active' },
    });
    const places = rows.map((r) => ({ city: r.city, province: r.province }));
    this.placesCache = { at: Date.now(), places };
    return places;
  }

  /**
   * What the board can actually be browsed BY — shortcuts built from live
   * listings rather than from a list somebody typed.
   *
   * ⚠️ Every entry here is a promise that clicking it shows rooms, so each
   * one carries the count that makes it true and anything with a count of
   * zero is never returned. A hardcoded "Student accommodation" shortcut
   * that lands on an empty board is the same defect as the location
   * autocomplete suggesting a town with no listings — which is why
   * suggestLocations() is drawn from the board too, and says so.
   *
   * ⚠️ It also means the shortcuts CHANGE as the board does, and that is the
   * point: a category disappears when its last room is let, instead of
   * becoming a dead link nobody notices.
   *
   * Cached for two minutes, per instance. Three aggregates on every visit to
   * the busiest page in the site is a real cost, and a shortcut row that is
   * two minutes stale shows a count one or two out — which is visible and
   * harmless — rather than a room that is gone, which is neither.
   */
  private categoriesCache: { at: number; value: unknown } | null = null;

  async categories() {
    const TWO_MINUTES = 2 * 60 * 1000;
    if (this.categoriesCache && Date.now() - this.categoriesCache.at < TWO_MINUTES) {
      return this.categoriesCache.value;
    }

    const LABELS: Record<string, string> = {
      shared_house: 'Shared house',
      en_suite: 'En-suite room',
      studio: 'Studio',
      private: 'Private room',
    };

    const [types, places, availableNow, total] = await Promise.all([
      this.prisma.room.groupBy({
        by: ['roomType'],
        where: { status: 'active' },
        _count: { id: true },
        orderBy: { _count: { id: 'desc' } },
      }),
      this.prisma.room.groupBy({
        by: ['city', 'province'],
        where: { status: 'active' },
        _count: { id: true },
        orderBy: { _count: { id: 'desc' } },
        take: 6,
      }),
      this.prisma.room.count({
        where: { status: 'active', ...availabilityClause(true, undefined, undefined) },
      }),
      this.prisma.room.count({ where: { status: 'active' } }),
    ]);

    const value = {
      roomTypes: types
        .filter((t) => t._count.id > 0)
        .map((t) => ({
          type: t.roomType,
          label: LABELS[t.roomType] ?? t.roomType,
          count: t._count.id,
        })),
      places: places
        .filter((p) => p._count.id > 0)
        .map((p) => ({ city: p.city, province: p.province, count: p._count.id })),
      // Omitted rather than shown as zero: a shortcut reading "Available now
      // (0)" is an invitation to an empty board.
      ...(availableNow > 0 && { availableNow }),
      total,
    };

    this.categoriesCache = { at: Date.now(), value };
    return value;
  }

  // ── Location landing pages (GEO/local SEO) ──────────────────────────────
  //
  // One indexable page per province, gated on live inventory. The gate and the
  // slug mapping live in locations.ts so the API, the sitemap and the page's
  // own 404 all read the same rule; see that file for why an empty landing page
  // is worse than no page.

  private locationsCache: { at: number; value: PublishedLocation[] } | null = null;

  /**
   * The provinces that currently qualify for a landing page — at or above the
   * inventory gate, highest first. The single source of truth for which
   * location pages exist: the sitemap advertises exactly these, and
   * `locationDetail` serves a 200 only for a slug in this set.
   */
  async publishedLocations(): Promise<PublishedLocation[]> {
    const TWO_MINUTES = 2 * 60 * 1000;
    if (this.locationsCache && Date.now() - this.locationsCache.at < TWO_MINUTES) {
      return this.locationsCache.value;
    }
    const rows = await this.prisma.room.groupBy({
      by: ['province'],
      where: { status: 'active' },
      _count: { id: true },
    });
    const value = publishedFromCounts(
      rows.map((r) => ({ province: r.province, count: r._count.id })),
    );
    this.locationsCache = { at: Date.now(), value };
    return value;
  }

  /**
   * A province landing page, or null when the slug names no province OR the
   * province sits below the gate. Null is the signal the controller turns into
   * a 404 and the component renders the status marker for — a gated-out
   * location must be a real 404, never a 200 "no rooms here yet" soft-404.
   *
   * The listings themselves come straight from `findAll`, so a location page
   * and the board filtered to the same province can never show different rooms.
   */
  async locationDetail(slug: string) {
    const province = provinceFromSlug(slug);
    if (!province) return null;

    const published = await this.publishedLocations();
    const match = published.find((p) => p.slug === slug);
    if (!match) return null;

    // 24, not the board's 12: a landing page earns its place by showing the
    // depth behind the search term, and it is one page with no pager of its own.
    const board = await this.findAll({ province, limit: 24, sortBy: 'featured' } as RoomFiltersDto);
    return { slug, province, count: match.count, ...board };
  }

  /**
   * Location suggestions for the search box.
   *
   * Drawn from cities that actually have live listings, not a static gazetteer:
   * suggesting "Bloemfontein" when nothing is let there sends people to an
   * empty result and teaches them the search is useless. Counts are returned
   * so the UI can say how many rooms are waiting.
   */
  async suggestLocations(query: string, limit = 8) {
    const term = query.trim();
    if (term.length < 2) return [];

    const rows = await this.prisma.room.groupBy({
      by: ['city', 'province'],
      where: {
        status: 'active',
        OR: [
          { city: { contains: term, mode: 'insensitive' } },
          { province: { contains: term, mode: 'insensitive' } },
          { locationDisplay: { contains: term, mode: 'insensitive' } },
        ],
      },
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
      take: limit,
    });

    return rows.map((r) => ({
      city: r.city,
      province: r.province,
      label: `${r.city}, ${r.province}`,
      roomCount: r._count.id,
    }));
  }

  /**
   * Tells everyone who saved a room that it is gone.
   *
   * They never applied, so no other notification reaches them — the room just
   * stops existing. notifiedUnavailableAt guards against sending twice if a
   * landlord lets, undoes, and lets again.
   */
  /** Tells open applicants the rent moved, and that they may withdraw. */
  private async notifyRentChange(roomId: string, oldRentCents: number, newRentCents: number) {
    try {
      const room = await this.prisma.room.findUniqueOrThrow({
        where: { id: roomId },
        select: { title: true, relistCount: true },
      });

      const open = await this.prisma.application.findMany({
        where: {
          roomId,
          cycle: room.relistCount,
          archivedAt: null,
          status: { in: ['pending', 'viewed', 'shortlisted'] },
        },
        include: { tenant: { select: { id: true, email: true, fullName: true, phone: true, phoneVerified: true } } },
      });
      if (open.length === 0) return;

      for (const application of open) {
        this.notice
          .deliver(application.tenant, {
            kind: 'rent_changed',
            title: `The rent on "${room.title}" changed while you were applying`,
            body: 'Open your application to see the new amount before you decide.',
            link: '/tenant/dashboard',
          }, (email) => this.notifications.sendRentChangedEmail(email, {
            tenantName: application.tenant.fullName,
            roomTitle: room.title,
            roomId,
            oldRentCents,
            newRentCents,
          }))
          .catch(() => {});
      }

      this.logger.log(
        `Rent on ${roomId} changed ${oldRentCents} -> ${newRentCents}; told ${open.length} applicant(s)`,
      );
    } catch (err) {
      this.logger.error(`Could not notify rent change for ${roomId}`, err as Error);
    }
  }

  private async notifySavers(roomId: string, reason: 'let' | 'removed') {
    try {
      const room = await this.prisma.room.findUnique({
        where: { id: roomId },
        select: { title: true, locationDisplay: true },
      });
      if (!room) return;

      const saves = await this.prisma.savedRoom.findMany({
        where: { roomId, notifiedUnavailableAt: null },
        include: { tenant: { select: { id: true, email: true, fullName: true, phone: true, phoneVerified: true } } },
      });
      if (saves.length === 0) return;

      await this.prisma.savedRoom.updateMany({
        where: { id: { in: saves.map((s) => s.id) } },
        data: { notifiedUnavailableAt: new Date() },
      });

      for (const save of saves) {
        this.notice
          .deliver(save.tenant, {
            kind: 'saved_room_gone',
            title: `A room you saved in ${room.locationDisplay} is gone`,
            body: room.title,
            link: '/tenant/saved',
          }, (email) => this.notifications.sendSavedRoomGoneEmail(email, {
            tenantName: save.tenant.fullName,
            roomTitle: room.title,
            locationDisplay: room.locationDisplay,
            reason,
          }))
          .catch(() => {});
      }

      this.logger.log(`Told ${saves.length} saver(s) that room ${roomId} is ${reason}`);
    } catch (err) {
      this.logger.error(`Could not notify savers for room ${roomId}`, err as Error);
    }
  }

  /**
   * Move a room from a known status to a new one, or refuse.
   *
   * ⚠️ One helper rather than five copies of the same three lines, because
   * five copies is how one of them ends up without the condition. Every status
   * transition in this file read the room, checked its status and then wrote
   * unconditionally — §93's shape — so a landlord acting while `accept` or
   * `cancel` was writing could leave the room in a status that contradicts the
   * letting on it.
   *
   * The old status goes in the WHERE clause, so Postgres blocks the second
   * writer on the row and re-evaluates it: exactly one caller sees count 1.
   */
  private async claimRoomStatus(
    id: string,
    from: string | string[],
    data: Record<string, unknown>,
    refusal: string,
  ) {
    const allowed = Array.isArray(from) ? from : [from];
    const claimed = await this.prisma.room.updateMany({
      where: { id, status: { in: allowed as never } },
      data,
    });
    if (claimed.count === 0) {
      const now = await this.prisma.room.findUnique({ where: { id }, select: { status: true } });
      throw new BadRequestException(`${refusal} (this one is ${now?.status ?? 'gone'})`);
    }
    return this.prisma.room.findUniqueOrThrow({ where: { id } });
  }

  private async assertOwner(roomId: string, landlordId: string) {
    const room = await this.prisma.room.findUnique({ where: { id: roomId } });
    if (!room) throw new NotFoundException('Room not found');
    if (room.landlordId !== landlordId) throw new ForbiddenException('You do not have permission to modify this room');
    return room;
  }

  // Kept for when billing is re-enabled — see file header comment and
  // PRE-LAUNCH-CHECKLIST.md. Re-enabling: uncomment this, uncomment
  // FREE_PLAN_ROOM_LIMIT above, and restore the two call sites in
  // create() and relist().
  //
  // private async enforcePlanLimit(landlordId: string) {
  //   const profile = await this.prisma.landlordProfile.findUnique({ where: { userId: landlordId } });
  //   if (profile?.planTier !== 'free') return;
  //
  //   const count = await this.prisma.room.count({
  //     where: { landlordId, status: { in: ['active', 'draft', 'reserved'] } },
  //   });
  //   if (count >= FREE_PLAN_ROOM_LIMIT) {
  //     throw new ForbiddenException(
  //       `Free plan allows up to ${FREE_PLAN_ROOM_LIMIT} active rooms. Upgrade to Pro for unlimited listings.`,
  //     );
  //   }
  // }
}
