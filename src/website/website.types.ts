export type WebsiteBusinessUnit = 'linxi' | 'website';
export type FeeState =
  'INCLUDED' | 'EXCLUDED' | 'OPTIONAL' | 'RECOMMENDED' | 'SELF_PAY' | 'UNKNOWN';
export type TransportMode = 'hsr' | 'private_vehicle' | 'flight' | 'other';
export type WebsiteHotelTier = 'A' | 'B' | 'C' | 'D';
export type ConfigStatus = 'enabled' | 'disabled';
export interface ConfigBase {
  id: string;
  status: ConfigStatus;
}
export interface WebsiteCity extends ConfigBase {
  imageId?: string | null;

  nameZh: string;
  nameEn: string;
  resourceId: string | null;
}
export interface WebsiteAttraction extends ConfigBase {
  address?: string;
  imageId?: string | null;

  cityId: string;
  parentId: string | null;
  nameZh: string;
  nameEn: string;
  resourceId: string | null;
  kind: 'attraction' | 'component';
  chargeable: boolean;
  price: string;
  descriptionZh: string;
  descriptionEn: string;
  recommendedMonths: number[];
}
export interface WebsiteConfigHotel extends ConfigBase {
  address?: string;

  cityId: string;
  nameZh: string;
  nameEn: string;
  // Public hotel reference; null for hotels maintained only by the website.
  resourceId: string | null;
  // Website price in CNY per room per night; "0" is a valid explicit value.
  price: string;
}
export interface WebsiteRouteVehicleOption {
  vehicleType: string;
  durationMinutes: number | null;
}
export interface WebsiteRoute extends ConfigBase {
  /** Only private_vehicle carries per-vehicle durations. */
  vehicleOptions?: WebsiteRouteVehicleOption[];
  distanceKm?: string | null;
  durationMinutes?: number | null;
  fromCityId: string;
  toCityId: string;
  mode: TransportMode;
  nameZh: string;
  nameEn: string;
  feeState: FeeState;
}
export interface WebsitePattern extends ConfigBase {
  cityId: string;
  nameZh: string;
  nameEn: string;
  attractionIds: string[];
}
export interface WebsiteSkeleton extends ConfigBase {
  nameZh: string;
  nameEn: string;
  days: Array<{ cityId: string; patternId: string | null }>;
}
export interface WebsiteTemplate extends ConfigBase {
  name: string;
  code: string;
  zh: string;
  en: string;
}
export interface WebsiteConfig {
  version: number;
  cities: WebsiteCity[];
  attractions: WebsiteAttraction[];
  hotels: WebsiteConfigHotel[];
  routes: WebsiteRoute[];
  patterns: WebsitePattern[];
  skeletons: WebsiteSkeleton[];
  templates: WebsiteTemplate[];
}
export type WebsiteConfigGroup = Exclude<keyof WebsiteConfig, 'version'>;
export type WebsiteConfigRecord = WebsiteConfig[WebsiteConfigGroup][number];
export interface WebsiteConfigOption {
  id: string;
  value: string;
  label: string;
}

export interface WebsiteInquiryInput {
  serviceDates?: string[] | null;
  businessUnit?: WebsiteBusinessUnit;
  countryItemId: string;
  customerName: string;
  plannedDays: number;
  requirements: string;
  ownerId?: string;
  contactInfo: string;
  receivedAt: string | null;
  contactChannel: string;
  whatsappSourceId: string;
  websiteInquiryNo: string;
  landingPage: string;
  acquisitionSource: string;
  startDate: string | null;
  pax: number | null;
  destinations: string[];
  internalRemark: string;
  status?: 'new' | 'planning' | 'quoted' | 'lost' | 'archived';
  lostReason: string;
}
export interface WebsiteInquiry extends WebsiteInquiryInput {
  mailSource?: { threadId: string; messageId: string; mailbox: string } | null;
  canEdit?: boolean;
  canArchive?: boolean;
  canCreateItinerary?: boolean;
  canTransfer?: boolean;
  canDelete: boolean;
  businessUnit: WebsiteBusinessUnit;
  hasActiveTour: boolean;
  confirmedItineraryId?: string | null;
  tripCardId?: string | null;
  hasLockedItinerary?: boolean;
  countryCode: string | null;
  countryOrRegion: string;
  id: string;
  code: string;
  ownerId: string;
  owner: string;
  status: 'new' | 'planning' | 'quoted' | 'lost' | 'archived';
  version: number;
  createdAt: string;
  updatedAt: string;
}
export interface WebsiteItem {
  id: string;
  attractionId: string | null;
  nameZh: string;
  nameEn: string;
  descriptionZh: string;
  descriptionEn: string;
  appears: boolean;
  feeState: FeeState;
}
export interface WebsiteLeg {
  isAirportPickup?: boolean;
  isAirportDropoff?: boolean;
  vehicleType?: string | null;
  distanceKm?: string | null;
  durationMinutes?: number | null;
  showInMileage?: boolean;
  id: string;
  routeId: string | null;
  fromCityId: string;
  toCityId: string;
  mode: TransportMode;
  nameZh: string;
  nameEn: string;
  feeState: FeeState;
}
export type WebsiteHotelPricingMode = 'tiered' | 'nightly';
export interface WebsiteHotelStay {
  nightlyOnly?: boolean;
  nightlySelected?: boolean;
  nightlyRooms?: number | null;
  nightlyRate?: string | null;
  id: string;
  tier: 'A' | 'B' | 'C' | 'D';
  cityId: string;
  // Website configuration hotel; distinct from the public hotel resourceId.
  configHotelId: string | null;
  resourceId: string | null;
  nameZh: string;
  nameEn: string;
  roomType: string;
  breakfastIncluded: boolean;
}
export interface WebsiteMeal {
  id: string;
  slot: 'breakfast' | 'lunch' | 'dinner';
  resourceId: string | null;
  restaurantZh: string;
  restaurantEn: string;
  feeState: FeeState;
}
export interface WebsiteService {
  id: string;
  nameZh: string;
  nameEn: string;
  appears: boolean;
  feeState: FeeState;
}
export interface WebsiteDay {
  internalRemark?: string;
  eventOrder?: string[];
  id: string;
  dayNumber: number;
  departCityId: string;
  endCityId: string;
  /** Config city IDs in travel order. An omitted field preserves a saved day's stops. */
  viaCityIds?: string[];
  overnightCityId: string | null;
  items: WebsiteItem[];
  legs: WebsiteLeg[];
  hotels: WebsiteHotelStay[];
  meals: WebsiteMeal[];
  guideLanguage: string;
  services: WebsiteService[];
}
export type WebsitePriceCategory =
  'hotel' | 'guide' | 'vehicle' | 'attraction' | 'meal';
export interface WebsitePriceComponent {
  category: WebsitePriceCategory;
  unitPrice: string | null;
  showInPdf: boolean;
}
export interface WebsiteVehiclePriceInput {
  priceComponents?: WebsitePriceComponent[];
  vehicleType: string | null;
  hotelTier: WebsiteHotelTier | null;
  unitPrice: string | null;
}
export interface WebsiteVehiclePrice extends WebsiteVehiclePriceInput {
  includesDriver: boolean;
  includesGuide: boolean;
}
export interface WebsiteQuotationOptions {
  vehicleTypes: (string | null)[];
  hotelTiers: (WebsiteHotelTier | null)[];
  includesDriver: boolean;
  includesGuide: boolean;
  driverDays: number[];
  guideServices: { dayNumber: number; language: string }[];
}
export interface WebsiteItineraryInput {
  hotelPricingMode?: WebsiteHotelPricingMode;
  nightlyShowHotelPrice?: boolean;
  nightlyVehiclePrices?: WebsiteVehiclePriceInput[];
  serviceDates?: string[] | null;
  reorderDraft?: WebsiteReorderDraft | null;
  title: string;
  duration: number;
  startDate: string | null;
  pax: number | null;
  configVersion: number;
  days: WebsiteDay[];
  deletedDays?: { day: WebsiteDay; originalDate: string | null }[];
  vehiclePrices: WebsiteVehiclePriceInput[];
}
export interface WebsiteItinerary extends WebsiteItineraryInput {
  quotedAt?: string | null;
  customerConfirmed?: boolean;
  canEditItinerary?: boolean;
  canConfirmItinerary?: boolean;
  canDownloadItinerary?: boolean;
  vehiclePrices: WebsiteVehiclePrice[];
  quotationOptions?: WebsiteQuotationOptions;
  businessUnit: WebsiteBusinessUnit;
  id: string;
  inquiryId: string;
  code: string;
  status: 'draft' | 'quoted';
  version: number;
  createdAt: string;
  updatedAt: string;
}
/** Internal reference only; never sent back as itinerary input or customer quotation. */
export interface WebsiteAttractionPriceReference {
  configVersion: number;
  items: Array<{
    dayId: string;
    itemId: string;
    attractionId: string | null;
    chargeable: boolean | null;
    price: string | null;
  }>;
  total: string;
}
export interface WebsiteItineraryResponse extends WebsiteItinerary {
  attractionPriceReference: WebsiteAttractionPriceReference;
}
export interface WebsiteValidation {
  templateCode?: string;
  code: string;
  severity: 'ERROR' | 'WARNING';
  message: string;
  dayNumber?: number;
  target?:
    | { kind: 'basics' | 'prices' | 'reorder' | 'reschedule' | 'addTransport' }
    | { kind: 'event'; id: string }
    | { kind: 'hotel'; tier?: WebsiteHotelTier; id?: string };
}
export interface WebsiteOutputDay {
  day: string;
  depart: string;
  transportation: string;
  sightseeing: string;
  hotel: string;
  meal: string;
}
export interface WebsiteOutput {
  hotelPricingMode?: WebsiteHotelPricingMode;
  nightlyHotelTotal?: string;
  title: string;
  itinerary: WebsiteOutputDay[];
  inclusions: string[];
  exclusions: string[];
  hotelOptions: Array<{
    tier: 'A' | 'B' | 'C' | 'D';
    city: string;
    hotel: string;
    roomType: string;
    roomCount?: number;
    nightlyRate?: string;
    subtotal?: string;
    checkoutDate?: string;
    tierLabel?: string;
    startDay?: number;
    endDay?: number;
    startDate?: string;
    endDate?: string;
    nights?: number;
    breakfastIncluded?: boolean;
  }>;
  // Schema 1 frozen outputs only contain vehicle/price; never infer missing facts.
  quotation: Array<{
    vehicle: string;
    price: string;
    vehicleType?: string | null;
    hotelTier?: WebsiteHotelTier | null;
    hotelCategory?: string;
    plan?: 'A' | 'B';
    includesDriver?: boolean;
    includesGuide?: boolean;
    services?: string;
    pax?: number | null;
    unitPrice?: string;
    totalPrice?: string | null;
    priceComponents?: Array<{
      category: WebsitePriceCategory;
      unitPrice: string;
    }>;
  }>;
  teamStandard?: Array<{
    category: 'hotel' | 'meal' | 'entry' | 'service' | 'driver' | 'transport';
    included: string[];
  }>;
  mileage?: Array<{
    route: string;
    distanceKm: string | null;
    durationMinutes: number | null;
    vehicleType?: string | null;
    transport: string;
  }>;
  quotationServices?: WebsiteQuotationOptions;
  notes: string[];
  /** Schema 6: separate statement below NOTES; absent in historical snapshots. */
  noShopping?: string;
}
export interface WebsitePreview {
  /** 历史冻结快照可能没有此字段，以已存双语输出为准。 */
  includeNoShopping?: boolean;
  serviceDates?: string[];
  itineraryId: string;
  sourceVersion: number;
  inquiryVersion: number;
  configVersion: number;
  schemaVersion: 6;
  validationVersion: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  issues: WebsiteValidation[];
  english: WebsiteOutput;
  chinese: WebsiteOutput;
}
export interface WebsiteQuotation extends WebsitePreview {
  id: string;
  code: string;
  confirmedAt: string;
  confirmedBy: string;
  acknowledgedWarnings: string[];
}
export const WEBSITE_LOG_ACTIONS = [
  'inquiry_created',
  'inquiry_updated',
  'inquiry_transferred',
  'inquiry_archived',
  'inquiry_lost',
  'itinerary_created',
  'itinerary_saved',
  'itinerary_copied',
  'itinerary_generated',
  'quotation_confirmed',
] as const;
export type WebsiteLogAction = (typeof WEBSITE_LOG_ACTIONS)[number];
export interface WebsiteLogChange {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  before: unknown;
  after: unknown;
  context?: {
    dayNumber?: number;
    nameZh?: string;
    nameEn?: string;
    hotelTier?: 'A' | 'B' | 'C' | 'D';
    mealSlot?: string;
    vehicleType?: string;
  };
}
export interface WebsiteLogReference {
  source?: 'entry';
  ref:
    | 'day'
    | 'event'
    | 'item'
    | 'leg'
    | 'hotel'
    | 'meal'
    | 'service'
    | 'guide'
    | 'city'
    | 'attraction'
    | 'route'
    | 'configHotel'
    | 'sharedHotel'
    | 'restaurant'
    | 'owner'
    | 'country';
  nameZh?: string;
  nameEn?: string;
  dayNumber?: number;
  hotelTier?: string;
  mealSlot?: string;
  mode?: string;
  code?: string;
}
export interface WebsiteLogDisplayChange extends Omit<
  WebsiteLogChange,
  'path'
> {
  fields: string[];
}
export interface WebsiteLogMetadata {
  creationMode?: 'copy';
  sourceId?: string;
  sourceCode?: string;
  transferReason?: string;
  lostReason?: string;
  quotationCode?: string;
}
export interface WebsiteInquiryLog {
  id: string;
  inquiryId: string;
  inquiryCode: string;
  businessUnit: WebsiteBusinessUnit;
  action: string;
  occurredAt: string;
  operatorId: string;
  operatorName: string;
  operatorUsername: string | null;
  targetType: 'inquiry' | 'itinerary';
  targetId: string;
  targetCode: string | null;
  summary: string | null;
  detail: string;
  metadata: WebsiteLogMetadata;
  changes: WebsiteLogChange[] | null;
  displayChanges: WebsiteLogDisplayChange[] | null;
}

/** Unapplied board edits; canonical details stay in their structured tables. */
export interface WebsiteReorderDraft {
  removedItemIds?: string[];
  transportCopies?: WebsiteLeg[];
  dayIds: string[];
  addedDayIds: string[];
  deletedDays: { id: string; dayNumber: number; date: string | null }[];
  placements: { dayId: string; itemIds: string[] }[];
  copies: {
    id: string;
    sourceId: string;
    parentId: string;
    dayId: string;
    placed: boolean;
  }[];
  overnight: { dayId: string; cityId: string }[];
}
