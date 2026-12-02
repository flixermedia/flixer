import { CollectionOf, Format, MaxLength, MinLength, Nullable, Property, Required } from "@tsed/schema";

export class CreateApiKeyRequest {

	@Property()
	@Required()
	@MinLength(1)
	@MaxLength(100)
	name!: string;

	@CollectionOf(String)
	scopes?: string[];

	@Property()
	@Nullable(String)
	@Format("date-time")
	expiresAt?: string | null;
}

export class UpdateApiKeyRequest {

	@Property()
	@MinLength(1)
	@MaxLength(100)
	name?: string;

	@CollectionOf(String)
	scopes?: string[];

	@Property()
	@Nullable(String)
	@Format("date-time")
	expiresAt?: string | null;
}
