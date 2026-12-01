import { Controller } from "@tsed/di";
import { BodyParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Get, Post } from "@tsed/schema";
import { BuddyPaymentFederationService } from "./buddyPaymentFederationService.js";

/**
 * Host-domain federated checkout endpoints authenticated by a short-lived
 * single-session handoff token (`t`). Ensures card tokenization and merchant
 * settlement stay on the content owner's domain.
 */
@Controller("/payments/federated")
export class PaymentsFederationController {

	constructor(private readonly paymentFederation: BuddyPaymentFederationService) {}

	@Get("/sessions/:sessionId")
	getSession(@PathParams("sessionId") sessionId: string, @QueryParams("t") token: string = "") {
		return this.paymentFederation.getPublicCheckoutSession(sessionId, token);
	}

	@Post("/sessions/:sessionId/pay")
	paySession(
		@PathParams("sessionId") sessionId: string,
		@BodyParams() body: { t?: string; sourceId?: string; paymentMethodId?: string; verificationToken?: string },
	) {
		return this.paymentFederation.completePublicCheckout(sessionId, body?.t ?? "", body ?? {});
	}
}
