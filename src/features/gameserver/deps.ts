import type {
	AcceptReportDeps,
	CheckGameserverLinksDeps,
	GameserverAuthDeps,
	GetGameserverPlayerDeps,
	GetGameserverUnitsDeps,
} from './ports';
import { getAllUnits, getPlayerByArmaId } from './infra/sqliteGameserver';
import * as linkRepo from './infra/sqliteGameserverLink';
import { configuredServers, getSigningKeys } from './infra/signingKeys';
import { countRefusal, writePendingRefusals } from './infra/refusalTally';
import { postLinkAlert } from './infra/alertWebhook';

const nowSeconds = () => Math.floor(Date.now() / 1000);

export const getGameserverPlayerDeps: GetGameserverPlayerDeps = {
	repo: { getPlayerByArmaId },
};

export const getGameserverUnitsDeps: GetGameserverUnitsDeps = {
	repo: { getAllUnits },
};

export const gameserverAuthDeps: GameserverAuthDeps = {
	signingKeys: getSigningKeys,
	countRefusal,
	nowSeconds,
};

export const acceptReportDeps: AcceptReportDeps = {
	repo: linkRepo,
	nowSeconds,
};

export const checkGameserverLinksDeps: CheckGameserverLinksDeps = {
	repo: linkRepo,
	configuredServers,
	flushRefusals: writePendingRefusals,
	notify: postLinkAlert,
	nowSeconds,
};
