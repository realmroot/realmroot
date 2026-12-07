Feature: Hosted authentication
  As an end user
  I want hosted sign-in, sign-up, recovery, and consent journeys
  So that I can authenticate through the tenant's configured policies

  Background:
    Given a first admin exists
    And hosted auth reads runtime settings from /api/configz

  @entrypoint:product-ui @journey:application-login-without-resource-access @proof:unit
  Scenario: Application login is independent from resource authorization
    Given I am signed in
    And an application requests a Resource Server I cannot access
    When I begin authorization for that application
    Then authentication and OIDC authorization continue
    And the inaccessible Resource Server contributes no scopes to the access token

  @entrypoint:product-ui @journey:application-visibility-admission @proof:integration
  Scenario: Application visibility controls Organization admission
    Given a public Application and a private Organization-owned Application exist
    When a Realmroot User authorizes the public Application
    Then authorization can continue without inheriting the owner's Organization or Teams
    And a stale active Organization session context is ignored after membership removal
    But disabling the owner Organization makes both public and private Applications unavailable
    When a User outside the owner Organization uses authorization code or device approval for the private Application
    Then Realmroot rejects the flow before issuing a code or Token
    When a workload credential from another Organization uses token exchange for the private Application
    Then Realmroot rejects the exchange before issuing a Token
    When an active member uses the private Application
    Then authorization can continue with that one Organization as tenant context
    When that member is removed before refreshing
    Then the Refresh Token exchange fails with invalid_grant

  @entrypoint:product-ui @journey:resource-scope-consent-boundary @proof:unit
  Scenario: Consent delegates only scopes the user already holds
    Given an application requests one automatic scope and one assigned scope from a visible Resource Server
    And I hold the assigned scope through a direct grant or Organization Role
    When I approve both scopes for that application and Resource Server
    Then the access token contains both scopes
    But consent does not create a direct grant or Role assignment

  @entrypoint:product-ui @journey:consent-unavailable-scopes @proof:unit
  Scenario: Consent shows requested scopes the user cannot delegate as unavailable
    Given an application requests an assigned scope from a visible Resource Server
    And I do not hold that scope in the selected authorization Context
    When I review the consent request
    Then the scope is listed as not available to my account
    And the page says the application will not receive it
    And scopes I hold are listed as requested

  @entrypoint:product-ui @journey:public-sign-in @proof:unit
  Scenario: Hosted sign-in renders enabled methods
    When I open /auth/sign-in
    Then I see the hosted sign-in card
    And enabled tenant sign-in methods are visible
    And credential errors appear with the active form before alternate sign-in methods

  @entrypoint:product-ui @journey:identifier-first-sign-in @proof:unit
  Scenario: Identifier-first sign-in carries the identifier into password auth
    Given identifier-first sign-in is enabled
    When I enter my email or username
    And I continue to password authentication
    Then the selected identifier is retained for credential submission

  @e2e @entrypoint:product-ui @journey:password-sign-in @proof:e2e
  Scenario: Password sign-in submits credentials to the real auth endpoint
    Given password sign-in is enabled
    When I submit valid credentials on /auth/sign-in
    Then I am authenticated
    And I land in Account Center

  @entrypoint:product-ui @journey:better-auth-password-migration @proof:unit
  Scenario: A directly imported Better Auth password remains usable
    Given a user credential was imported from Better Auth
    When I submit the existing password on /auth/sign-in
    Then Realmroot verifies the Better Auth scrypt credential
    And a pre-existing Realmroot password remains valid when both credentials were merged

  @entrypoint:product-ui @journey:passwordless-linkage @proof:unit
  Scenario: Passwordless mode removes password UI and blocks native password endpoints
    Given password sign-in is disabled by tenant policy
    When I open hosted sign-in
    Then password controls are not available
    And direct password auth endpoint calls are rejected

  @entrypoint:product-ui @journey:normal-signup-signin-account @proof:unit
  Scenario: Sign-up, sign-in, and Account Center complete as one real journey
    Given public sign-up is enabled
    And system email delivery is ready
    When I create a user from hosted sign-up
    Then sign-in is blocked until I verify the email address
    When I follow the verification message
    And I sign in as that user
    Then Account Center loads for the created account

  @entrypoint:product-ui @journey:sign-up @proof:unit
  Scenario: Hosted sign-up creates an account
    Given public sign-up is enabled
    And system email delivery is not ready
    When I submit name, email, username, and password on /auth/sign-up
    Then the account is created through the real auth endpoint
    And the authenticated session continues without claiming a verification message was sent

  @entrypoint:product-ui @journey:sign-up-disabled @proof:unit
  Scenario: Disabled sign-up blocks UI and direct API registration
    Given public sign-up is disabled
    When I open hosted sign-up
    Then registration is unavailable
    And direct sign-up endpoint calls are rejected

  @entrypoint:product-ui @journey:email-otp-sign-in @proof:unit
  Scenario: Email OTP sign-in completes code flow
    Given email code sign-in is enabled
    When I request an email code
    Then the selected email-code form replaces the method chooser
    And I submit the latest verification code
    Then I am authenticated

  @entrypoint:product-ui @journey:email-otp @proof:unit
  Scenario: Email OTP connector settings control native email code endpoints
    Given managed Email code settings are changed in Console
    When I request or verify an email OTP
    Then the native auth endpoints follow the managed connector policy

  @entrypoint:product-ui @journey:password-recovery @proof:unit
  Scenario: Password recovery requests and completes OTP reset
    Given a user exists with password sign-in
    When I request password recovery
    And I submit the latest reset code with matching new-password confirmation
    Then the password is changed
    And the confirmation offers a return to hosted sign-in

  @entrypoint:product-ui @journey:email-verification @proof:unit
  Scenario: Email verification requests and completes verification
    Given a user has an unverified email
    When I request verification
    And I submit the latest verification code
    Then the email is marked verified
    And the confirmation offers a return to hosted sign-in

  @entrypoint:product-ui @journey:email-readiness-verification @proof:integration
  Scenario: Email readiness activates verification without locking existing accounts
    Given an existing password account has an unverified email
    And system email delivery becomes ready
    When I sign in with valid credentials
    Then sign-in is blocked and a verification message is sent
    When I follow the verification message
    Then I can sign in to the existing account

  @entrypoint:product-ui @journey:hosted-auth-error-flow @proof:unit
  Scenario: Hosted auth errors show recovery UI
    When hosted callback or session state contains an error
    Then a compact recovery screen is shown
    And the raw error context is surfaced to the user
    And OAuth error descriptions remain visible in consent and device submission failures
    And authentication library errors use the hosted error page in production
    And route loading failures, rendering failures, and missing pages show a recovery screen

  @entrypoint:product-ui @journey:browser-auth-failure-page @proof:unit
  Scenario: Browser authorization and connection failures reach a hosted error page
    When a browser GET or POST navigation to authorization, logout, or an identity or resource callback fails
    Then the browser reaches a local error page with the failure code and public description
    And unexpected server failures do not expose internal details
    But API requests and existing OAuth callback redirects retain their protocol responses

  @entrypoint:product-ui @journey:oidc-hosted-sign-in-context @proof:unit
  Scenario: Hosted sign-in shows OIDC application context
    Given an OIDC client starts authorization
    When I arrive at hosted sign-in
    Then the application context is visible

  @e2e @entrypoint:product-ui @journey:oauth-authorization-context-selection @proof:e2e
  Scenario: OAuth authorization selects an explicit tenant Context
    Given a public OIDC Application requests a public native Resource Server
    And the signed-in User belongs to multiple active Organizations
    When authorization continues after sign-in
    Then Realmroot offers the User Context and every active Organization Context
    And it does not infer the OAuth Context from the session's active Organization
    When I select one Context and continue authorization
    Then the selected Context is validated against current membership
    And the authorization code and access token retain only that Context
    And selecting the User Context issues no Organization claim

  @entrypoint:product-ui @journey:oauth-silent-authorization-context @proof:integration
  Scenario: Silent authorization reuses the Context the User already authorized
    Given a public OIDC Application requests a public native Resource Server
    And the signed-in User belongs to multiple active Organizations
    And the User authorized the Application for those scopes and that Resource in one Context
    When the Application sends the same authorization request with prompt=none
    Then Realmroot issues an authorization code in that Context without showing the Context picker
    When the User has authorized the Application in several Contexts
    Then a prompt=none request uses the Context last picked for that Application in this browser
    But without a remembered pick in this browser it fails with interaction_required
    And a remembered pick naming a Context without current membership or a covering authorization is ignored
    And a forged or unsigned remembered pick is ignored
    And it fails with consent_required when no Context holds a covering authorization
    And an interactive request still offers the Context picker
    And a User with a single Context is authorized in it without the Context picker

  @entrypoint:product-ui @journey:oidc-resource-authorization @proof:integration
  Scenario: Hosted OIDC authorization preserves the requested resource identifier
    Given an OIDC client starts authorization with a protected resource URL
    When the user completes hosted sign-in
    Then Realmroot exchanges the authorization code for an access token whose audience is that URL

  @entrypoint:product-ui @journey:oauth-multi-resource-grant @proof:unit
  Scenario: One authorization grant covers multiple protected resources
    Given an OIDC client requests two registered protected resources with their allowed scopes
    When I approve the combined request once
    Then Realmroot records consent for both protected resources
    And the authorization code can issue an audience-restricted access token for either granted resource
    And the refresh token remains bound to the full original resource grant
    But a token request for a resource outside the original grant is rejected

  @entrypoint:product-ui @journey:oauth-incremental-resource-consent @proof:integration
  Scenario: Newly requested Resource scopes are never silently narrowed by an earlier consent
    Given I approved a consent-required application for scopes on two protected resources in one request
    And the application is later allowed a further automatic scope on one of those resources
    When the application requests the earlier and the new scope for that resource
    Then Realmroot asks me to consent to the expanded request instead of reusing the earlier consent
    And a non-interactive request for it fails with consent_required instead of issuing a narrowed code
    When I approve the expanded request
    Then the access token for that resource carries every approved scope

  @entrypoint:product-ui @journey:oidc-native-token-verification @proof:integration
  Scenario: Native OIDC clients can verify issued identity tokens
    Given a native OIDC client uses a standards-compliant JOSE verifier
    When Realmroot publishes discovery metadata and signs an identity token
    Then discovery advertises RS256 identity token signing
    And public keys are also available from the conventional well-known JWKS endpoint
    And the JWKS endpoints support metadata probes
    And the published RSA public key declares signature verification usage
    And the token can be verified with that key

  @entrypoint:product-ui @journey:oidc-preview-wildcard-redirect @proof:integration
  Scenario: Per-branch preview deployments sign in through one wildcard host
    Given an Application registers "https://*-app.example.com/callback" as a redirect URI
    And it registers "https://*-app.example.com/" as a post sign-out redirect URI
    And it registers "https://*-app.example.com" as a CORS origin
    When a preview at "https://feature-1-app.example.com" starts authorization with its own callback
    Then Realmroot issues the authorization code to that callback
    And the preview origin may call the token endpoint cross-origin
    And RP-initiated logout returns to the preview's post sign-out redirect URI
    But a host that adds a label, drops the label prefix, or changes the scheme, port, path, or fixed suffix is not registered
    And URIs registered without a wildcard still match exactly

  @entrypoint:product-ui @journey:oidc-provider-logout @proof:integration
  Scenario: OIDC provider logout ends the browser session
    Given I am signed in through an OIDC application
    When the application sends my identity token to the end-session endpoint
    Then Realmroot revokes the server session
    And Realmroot expires the browser session cookie and cache
    And a subsequent authorization request requires hosted sign-in

  @entrypoint:product-ui @journey:oauth-consent @proof:unit
  Scenario: OAuth consent approves requested scopes
    Given a third-party OIDC application requests scopes
    And its protected resource is Realm-wide
    When I approve consent without an active Organization context
    Then Realmroot redirects to the client callback with an authorization result
    And the signed OAuth request context remains available while consent is completed
    And the access token retains the approved resource scopes
    And first consent shows every requested scope while expanded consent emphasizes only newly requested scopes
    And reauthorization distinguishes scopes already approved without inventing permission names or icons
    And an incomplete consent URL shows a recovery state without exposing validation internals
    And the hosted consent helpers remain private Account APIs outside the public OpenAPI contract

  @entrypoint:product-ui @journey:oauth-consent-account-switch @proof:unit
  Scenario: OAuth consent can switch accounts without losing the request
    Given a third-party OIDC application requests scopes
    When I switch accounts from the consent page
    Then Realmroot returns to the same consent request after sign-in
    And consent granted by the previous account is not reused for the new account

  @entrypoint:product-ui @journey:oauth-consent-deny @proof:unit
  Scenario: OAuth consent denial returns safely to the client callback
    Given a third-party OIDC application requests scopes
    When I deny consent
    Then Realmroot redirects to the client callback with a denial result

  @entrypoint:product-ui @journey:better-auth-device-approval @proof:unit
  Scenario: Device approval requires a signed-in browser session
    Given a public native application requests a Better Auth device approval code
    When I open the device verification link while signed out
    Then hosted sign-in preserves the device verification return path
    And code entry and the approval decision continue on the same hosted device page
    And approving or denying the device code requires the signed-in browser session

  @entrypoint:product-ui @journey:request-initialization-failure @proof:unit
  Scenario: Request initialization errors have an independent final response
    Given database or authentication configuration loading fails before routing
    When a browser opens an authorization or callback URL
    Then a standalone error document explains the failure and offers safe recovery links
    And API callers retain JSON errors and OAuth callers retain OAuth error responses
    And the response is not cached and does not expose internal failure details

  @e2e @entrypoint:product-ui @journey:browser-fatal-recovery @proof:e2e
  Scenario: Hosted interaction remains readable when the application cannot run
    When JavaScript is disabled or the application entry script cannot load
    Then an independent recovery screen remains visible with navigation controls
    When application rendering, an uncaught error, or an unhandled promise rejection fails
    Then the application is hidden and the final recovery screen is shown
    And no authorization decision is automatically repeated
    And denied preference storage does not prevent sign-in or error pages from rendering

  @entrypoint:product-ui @journey:authorization-unavailable-contexts @proof:unit
  Scenario: Authorization without an available Context explains how to recover
    When the authorization request offers no available Contexts
    Then authorization stays disabled and the page explains that another account or administrator is needed
    And loading failures offer account switching without losing the authorization request
    And sign-up and recovery configuration failures show an error instead of enabling an unconfigured form
