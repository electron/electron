// Copyright (c) 2022 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/webauthn/electron_authenticator_request_delegate.h"

#if BUILDFLAG(IS_MAC)
#include <utility>

#include "base/base64.h"
#include "base/containers/span.h"
#include "base/no_destructor.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/browser_thread.h"
#include "device/fido/mac/credential_metadata.h"
#include "shell/browser/electron_browser_context.h"
#include "shell/browser/webauthn/electron_platform_passkeys_authenticator.h"
#include "shell/common/electron_constants.h"
#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
#include "extensions/browser/extension_registry.h"
#include "extensions/common/constants.h"
#include "extensions/common/extension.h"
#include "url/origin.h"
#endif  // BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
#endif

namespace electron {

ElectronWebAuthenticationDelegate::~ElectronWebAuthenticationDelegate() =
    default;

bool ElectronWebAuthenticationDelegate::SupportsResidentKeys(
    content::RenderFrameHost* render_frame_host) {
  return true;
}

#if BUILDFLAG(IS_MAC)
// static
std::string&
ElectronWebAuthenticationDelegate::touch_id_keychain_access_group() {
  static base::NoDestructor<std::string> value;
  return *value;
}

// static
bool& ElectronWebAuthenticationDelegate::platform_passkeys_enabled() {
  static bool value = false;
  return value;
}

// static
void ElectronWebAuthenticationDelegate::SetTouchIdKeychainAccessGroup(
    std::string access_group) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  touch_id_keychain_access_group() = std::move(access_group);
}

// static
bool ElectronWebAuthenticationDelegate::IsTouchIdConfigured() {
  return !touch_id_keychain_access_group().empty();
}

// static
void ElectronWebAuthenticationDelegate::SetPlatformPasskeysEnabled(
    bool enabled) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  platform_passkeys_enabled() = enabled;
}

// static
bool ElectronWebAuthenticationDelegate::IsPlatformPasskeysEnabled() {
  return platform_passkeys_enabled();
}

std::optional<content::WebAuthenticationDelegate::TouchIdAuthenticatorConfig>
ElectronWebAuthenticationDelegate::GetTouchIdAuthenticatorConfig(
    content::BrowserContext* browser_context) {
  // The metadata-secret pref is read-then-written; serialize on the UI thread
  // to avoid two callers each generating a fresh secret and clobbering each
  // other's credentials.
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  const std::string& access_group = touch_id_keychain_access_group();
  if (access_group.empty()) {
    return std::nullopt;
  }

  PrefService* prefs =
      static_cast<ElectronBrowserContext*>(browser_context)->prefs();
  std::string metadata_secret =
      prefs->GetString(kWebAuthnTouchIdMetadataSecretPrefName);
  if (metadata_secret.empty() ||
      !base::Base64Decode(metadata_secret, &metadata_secret)) {
    metadata_secret = device::fido::mac::GenerateCredentialMetadataSecret();
    prefs->SetString(kWebAuthnTouchIdMetadataSecretPrefName,
                     base::Base64Encode(base::as_byte_span(metadata_secret)));
  }

  return TouchIdAuthenticatorConfig{
      .keychain_access_group = access_group,
      .metadata_secret = std::move(metadata_secret)};
}

void ElectronWebAuthenticationDelegate::
    IsUserVerifyingPlatformAuthenticatorAvailableOverride(
        content::RenderFrameHost* render_frame_host,
        base::OnceCallback<void(std::optional<bool>)> callback) {
  // When platform passkeys are enabled and available, report `true` so that
  // isUserVerifyingPlatformAuthenticatorAvailable() reflects the passkey
  // authenticator, not just Touch ID. Otherwise defer to the default (nullopt).
  if (IsPlatformPasskeysEnabled() &&
      ElectronPlatformPasskeysAuthenticator::IsAvailable()) {
    std::move(callback).Run(true);
    return;
  }
  std::move(callback).Run(std::nullopt);
}

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
bool ElectronWebAuthenticationDelegate::
    OverrideCallerOriginAndRelyingPartyIdValidation(
        content::BrowserContext* browser_context,
        const url::Origin& caller_origin,
        const std::string& relying_party_id) {
  if (!browser_context) {
    return false;
  }

  if (caller_origin.scheme() != extensions::kExtensionScheme) {
    return false;
  }

  extensions::ExtensionRegistry* registry =
      extensions::ExtensionRegistry::Get(browser_context);
  if (!registry) {
    return false;
  }

  const extensions::Extension* extension =
      registry->enabled_extensions().GetByID(caller_origin.host());
  if (!extension) {
    return false;
  }

  return relying_party_id == extension->id();
}
#endif  // BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
#endif  // BUILDFLAG(IS_MAC)

}  // namespace electron
