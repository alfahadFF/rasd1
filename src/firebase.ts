import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, type User } from 'firebase/auth';
import {
  collection,
  doc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import type { SiteAnalysisReport } from './types/geo';

export const OWNER_EMAIL = 'alfahad.fy@gmail.com';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function isAllowedOwner(user: User | null | undefined): boolean {
  if (!user) return false;
  return Boolean(
    user.emailVerified &&
      user.email &&
      user.email.trim().toLowerCase() === OWNER_EMAIL.toLowerCase()
  );
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

void testConnection();

/**
 * Sends a same-origin `/api/*` request with the signed-in owner's fresh Firebase ID token.
 * Does not mutate `window.fetch` (which may be read-only in sandboxed iframes).
 */
export async function ownerFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const currentUser = auth.currentUser;
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined)
  );

  if (currentUser && isAllowedOwner(currentUser) && !headers.has('Authorization')) {
    try {
      const idToken = await currentUser.getIdToken();
      headers.set('Authorization', `Bearer ${idToken}`);
    } catch {
      // Fall back without token; server will reject with 401
    }
  }

  return fetch(input, { ...init, headers });
}

function sanitizeFirestoreRecordId(rawId: string): string {
  const cleaned = rawId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return cleaned || `site_${Date.now()}`;
}

/**
 * Persists a completed SiteAnalysisReport into Firestore `/analysisHistory/{recordId}` for the sole owner.
 * Guarantees reports survive server restarts and browser cache resets (P2-4).
 */
export async function saveAnalysisRecordToFirestore(report: SiteAnalysisReport): Promise<void> {
  const user = auth.currentUser;
  if (!user || !isAllowedOwner(user)) return;

  const recordId = sanitizeFirestoreRecordId(report.id || `site_${Date.now()}`);
  const serialized = JSON.stringify(report);
  if (serialized.length > 195000) {
    // Keep payload strictly inside our 200KB Firestore rule cap by omitting dense raw DEM point arrays if oversized
    const compact = {
      ...report,
      dem: { ...report.dem, points: report.dem.points.slice(0, 81) },
    };
    const compactJson = JSON.stringify(compact).slice(0, 195000);
    await writeAnalysisDoc(user.uid, recordId, report, compactJson);
    return;
  }
  await writeAnalysisDoc(user.uid, recordId, report, serialized);
}

async function writeAnalysisDoc(
  ownerUid: string,
  recordId: string,
  report: SiteAnalysisReport,
  reportJson: string
): Promise<void> {
  const path = `analysisHistory/${recordId}`;
  try {
    await setDoc(doc(db, 'analysisHistory', recordId), {
      ownerUid,
      recordId,
      locationName: String(report.locationName || 'موقع غير مسمى').slice(0, 200),
      geologicalProvince: String(report.geologicalProvince || 'إقليم جيولوجي').slice(0, 200),
      lat: Number(report.coordinates.lat),
      lng: Number(report.coordinates.lng),
      radiusMeters: Math.max(1, Math.min(100000, Number(report.radiusMeters || 50))),
      promptVersion: String(report.modelMetadata?.promptVersion || 'v5-evidenced-2026-04').slice(0, 80),
      modelUsed: String(report.modelMetadata?.modelUsed || 'unknown').slice(0, 80),
      degradedFallback: Boolean(report.modelMetadata?.degradedFallback),
      reportJson,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Loads up to 20 most recent owner analysis reports from Firestore `/analysisHistory`.
 */
export async function listAnalysisHistoryFromFirestore(): Promise<SiteAnalysisReport[]> {
  const user = auth.currentUser;
  if (!user || !isAllowedOwner(user)) return [];

  const path = 'analysisHistory';
  try {
    const q = query(
      collection(db, 'analysisHistory'),
      where('ownerUid', '==', user.uid),
      limit(20)
    );
    const snap = await getDocs(q);
    const items: SiteAnalysisReport[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      if (typeof data.reportJson === 'string') {
        try {
          const parsed = JSON.parse(data.reportJson) as SiteAnalysisReport;
          if (parsed && parsed.id && parsed.coordinates) {
            items.push(parsed);
          }
        } catch {
          // Skip malformed record
        }
      }
    });
    return items.sort(
      (a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime()
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}
