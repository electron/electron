// Copyright (c) 2026 Electron contributors.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_NET_PROXYING_CERT_VERIFIER_SERVICE_H_
#define ELECTRON_SHELL_BROWSER_NET_PROXYING_CERT_VERIFIER_SERVICE_H_

#include <memory>
#include <set>
#include <string>

#include "base/containers/unique_ptr_adapters.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "net/cert/x509_certificate.h"
#include "services/network/public/mojom/cert_verifier_service.mojom.h"

namespace electron {

class NetworkContextService;

struct VerifyRequestParams {
  std::string hostname;
  std::string default_result;
  int error_code = 0;
  scoped_refptr<net::X509Certificate> certificate;
  scoped_refptr<net::X509Certificate> validated_certificate;
  bool is_issued_by_known_root = false;

  VerifyRequestParams() noexcept;
  VerifyRequestParams(const VerifyRequestParams&);
  ~VerifyRequestParams();
};

using CertVerifyProc =
    base::RepeatingCallback<void(const VerifyRequestParams& request,
                                 base::OnceCallback<void(int)>)>;

// Browser-process proxy for cert_verifier::mojom::CertVerifierService that
// consults a session's custom CertVerifyProc (session.setCertificateVerifyProc)
// after Chromium's upstream verifier produces its default result.
class ProxyingCertVerifierService
    : public cert_verifier::mojom::CertVerifierService,
      public cert_verifier::mojom::CertVerifierServiceClient {
 public:
  ProxyingCertVerifierService(
      NetworkContextService* network_context_service,
      mojo::PendingReceiver<cert_verifier::mojom::CertVerifierService>
          service_receiver,
      mojo::PendingRemote<cert_verifier::mojom::CertVerifierServiceClient>
          client,
      mojo::PendingRemote<cert_verifier::mojom::CertVerifierService>
          upstream_service,
      mojo::PendingReceiver<cert_verifier::mojom::CertVerifierServiceClient>
          upstream_client_receiver);
  ~ProxyingCertVerifierService() override;

  ProxyingCertVerifierService(const ProxyingCertVerifierService&) = delete;
  ProxyingCertVerifierService& operator=(const ProxyingCertVerifierService&) =
      delete;

  // Records the NetworkContextService whose NetworkContext is currently being
  // initialized in StoragePartitionImpl::InitNetworkContext(), so the
  // immediately following GetNewCertVerifier() call wraps it.
  static void SetPendingNetworkContextService(
      base::WeakPtr<NetworkContextService> service);

  // Notifies the Network Service's MojoCertVerifier that the session's custom
  // CertVerifyProc changed, invalidating cached verification results,
  // preventing new requests from joining pre-change coalesced jobs, and
  // superseding in-flight verify callbacks from the previous proc.
  void OnCertVerifyProcChanged();

  // cert_verifier::mojom::CertVerifierService:
  void EnableNetworkAccess(
      mojo::PendingRemote<network::mojom::URLLoaderFactory> url_loader_factory,
      mojo::PendingRemote<cert_verifier::mojom::URLLoaderFactoryConnector>
          reconnector) override;
  void Verify(const net::CertVerifier::RequestParams& params,
              const net::NetLogSource& net_log_source,
              mojo::PendingRemote<cert_verifier::mojom::CertVerifierRequest>
                  cert_verifier_request) override;
  void Verify2QwacBinding(const std::string& binding,
                          const std::string& hostname,
                          const scoped_refptr<net::X509Certificate>& tls_cert,
                          const net::NetLogSource& net_log_source,
                          Verify2QwacBindingCallback callback) override;
  void SetConfig(const net::CertVerifier::Config& config) override;

  // cert_verifier::mojom::CertVerifierServiceClient:
  void OnCertVerifierChanged() override;

 private:
  class PendingVerifyRequest;

  void OnDisconnect();
  void OnChangeFlushComplete(uint32_t version) noexcept;
  void RemovePendingRequest(const PendingVerifyRequest* request);
  [[nodiscard]] CertVerifyProc GetCertVerifyProc() const;

  const raw_ptr<NetworkContextService> network_context_service_;
  mojo::Remote<cert_verifier::mojom::CertVerifierServiceClient> client_;
  // Declared before |service_receiver_| so |service_receiver_| is closed first
  // during destruction; otherwise destroying |upstream_service_| would drop
  // in-flight Verify2QwacBinding response callbacks while |service_receiver_|
  // is still connected.
  mojo::Remote<cert_verifier::mojom::CertVerifierService> upstream_service_;
  mojo::Receiver<cert_verifier::mojom::CertVerifierServiceClient>
      upstream_client_receiver_;
  mojo::Receiver<cert_verifier::mojom::CertVerifierService> service_receiver_;
  bool enable_network_access_called_ = false;
  bool waiting_for_change_flush_ = false;
  std::set<std::unique_ptr<PendingVerifyRequest>, base::UniquePtrComparator>
      pending_requests_;
  base::WeakPtrFactory<ProxyingCertVerifierService> change_flush_weak_factory_{
      this};
};

}  // namespace electron

#endif  // ELECTRON_SHELL_BROWSER_NET_PROXYING_CERT_VERIFIER_SERVICE_H_
