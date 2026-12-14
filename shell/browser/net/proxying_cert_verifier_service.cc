// Copyright (c) 2026 Electron contributors.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/net/proxying_cert_verifier_service.h"

#include <array>
#include <optional>
#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/no_destructor.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/network_service_instance.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "mojo/public/cpp/bindings/message.h"
#include "mojo/public/cpp/bindings/pending_flush.h"
#include "net/base/net_errors.h"
#include "net/cert/cert_status_flags.h"
#include "net/cert/cert_verify_result.h"
#include "services/cert_verifier/public/mojom/cert_verifier_service_factory.mojom-test-utils.h"
#include "shell/browser/net/network_context_service.h"

namespace electron {

namespace {

class CertVerifierServiceFactoryInterceptor final
    : public cert_verifier::mojom::
          CertVerifierServiceFactoryInterceptorForTesting {
 public:
  CertVerifierServiceFactoryInterceptor() = default;
  ~CertVerifierServiceFactoryInterceptor() override = default;

  CertVerifierServiceFactoryInterceptor(
      const CertVerifierServiceFactoryInterceptor&) = delete;
  CertVerifierServiceFactoryInterceptor& operator=(
      const CertVerifierServiceFactoryInterceptor&) = delete;

  void Arm(base::WeakPtr<NetworkContextService> service) {
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    DCHECK(!pending_service_);
    pending_service_ = std::move(service);
    content::SetCertVerifierServiceFactoryForTesting(this);
  }

 private:
  // cert_verifier::mojom::CertVerifierServiceFactoryInterceptorForTesting:
  [[nodiscard]] cert_verifier::mojom::CertVerifierServiceFactory*
  GetForwardingInterface() override {
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    content::SetCertVerifierServiceFactoryForTesting(nullptr);
    auto* const factory = content::GetCertVerifierServiceFactory();
    content::SetCertVerifierServiceFactoryForTesting(this);
    return factory;
  }

  void GetNewCertVerifier(
      mojo::PendingReceiver<cert_verifier::mojom::CertVerifierService> receiver,
      mojo::PendingReceiver<cert_verifier::mojom::CertVerifierServiceUpdater>
          updater,
      mojo::PendingRemote<cert_verifier::mojom::CertVerifierServiceClient>
          client,
      cert_verifier::mojom::CertVerifierCreationParamsPtr creation_params)
      override {
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    content::SetCertVerifierServiceFactoryForTesting(nullptr);
    const auto pending_service = std::exchange(pending_service_, nullptr);
    auto* const upstream_factory = content::GetCertVerifierServiceFactory();
    if (!pending_service) {
      upstream_factory->GetNewCertVerifier(
          std::move(receiver), std::move(updater), std::move(client),
          std::move(creation_params));
      return;
    }

    mojo::PendingRemote<cert_verifier::mojom::CertVerifierService>
        upstream_service;
    mojo::PendingReceiver<cert_verifier::mojom::CertVerifierServiceClient>
        upstream_client;
    upstream_factory->GetNewCertVerifier(
        upstream_service.InitWithNewPipeAndPassReceiver(), std::move(updater),
        upstream_client.InitWithNewPipeAndPassRemote(),
        std::move(creation_params));

    pending_service->AttachCertVerifierService(
        std::make_unique<ProxyingCertVerifierService>(
            pending_service.get(), std::move(receiver), std::move(client),
            std::move(upstream_service), std::move(upstream_client)));
  }

  base::WeakPtr<NetworkContextService> pending_service_;
};

[[nodiscard]] int SanitizeClientError(const int error_from_client) {
  // Only allow documented values: OK (0), ERR_FAILED (-2), and defined
  // certificate errors. Rejecting ERR_IO_PENDING (-1), positive values,
  // undefined error codes, and non-certificate control-flow errors (such as
  // ERR_ECH_NOT_NEGOTIATED or ERR_DNS_NAME_HTTPS_ONLY) prevents crashes and
  // hangs in SSLClientSocketImpl / SSLConnectJob / URLRequestHttpJob.
  if (error_from_client == net::OK || error_from_client == net::ERR_FAILED ||
      (net::IsCertificateError(error_from_client) &&
       net::IsOkOrDefinedError(error_from_client))) {
    return error_from_client;
  }
  return net::ERR_FAILED;
}

[[nodiscard]] net::CertStatus MapNetErrorToCertStatus(const int error) {
  if (!net::IsCertificateError(error)) {
    return 0;
  }
  static constexpr auto kCertStatusFlags = std::to_array<net::CertStatus>({
#define CERT_STATUS_FLAG(label, value) net::CERT_STATUS_##label,
#include "net/cert/cert_status_flags_list.h"
#undef CERT_STATUS_FLAG
  });
  for (const net::CertStatus status : kCertStatusFlags) {
    if (net::IsCertStatusError(status) &&
        net::MapCertStatusToNetError(status) == error) {
      return status;
    }
  }
  return net::CERT_STATUS_INVALID;
}

}  // namespace

VerifyRequestParams::VerifyRequestParams() noexcept = default;
VerifyRequestParams::~VerifyRequestParams() = default;
VerifyRequestParams::VerifyRequestParams(const VerifyRequestParams&) = default;

class ProxyingCertVerifierService::PendingVerifyRequest
    : public cert_verifier::mojom::CertVerifierRequest {
 public:
  PendingVerifyRequest(
      ProxyingCertVerifierService* const service,
      std::string hostname,
      scoped_refptr<net::X509Certificate> certificate,
      mojo::PendingRemote<cert_verifier::mojom::CertVerifierRequest>
          client_request)
      : service_(service),
        hostname_(std::move(hostname)),
        certificate_(std::move(certificate)),
        client_request_(std::move(client_request)) {}

  ~PendingVerifyRequest() override = default;

  PendingVerifyRequest(const PendingVerifyRequest&) = delete;
  PendingVerifyRequest& operator=(const PendingVerifyRequest&) = delete;

  void Start(cert_verifier::mojom::CertVerifierService* const upstream_service,
             const net::CertVerifier::RequestParams& params,
             const net::NetLogSource& net_log_source) {
    // base::Unretained is safe because |this| owns both Mojo endpoints.
    client_request_.set_disconnect_handler(base::BindOnce(
        &PendingVerifyRequest::OnDisconnect, base::Unretained(this)));
    auto upstream_remote = upstream_request_.BindNewPipeAndPassRemote();
    upstream_request_.set_disconnect_handler(base::BindOnce(
        &PendingVerifyRequest::OnDisconnect, base::Unretained(this)));
    upstream_service->Verify(params, net_log_source,
                             std::move(upstream_remote));
  }

  void OnCertVerifyProcChanged(mojo::PendingFlush client_flush) {
    // Immediately supersede any pending JS callback or earlier post-flush
    // barrier so an old proc cannot complete this request.
    weak_factory_.InvalidateWeakPtrs();
    waiting_for_flush_ = true;

    // Pause the Network Service's CertVerifierRequest receiver until
    // CertVerifierServiceClient::OnCertVerifierChanged() has finished on the
    // Network Service IO thread. Consumers that cancel and retry on
    // OnCertVerifierChanged() (such as TransportClientSocketPool) close
    // |client_request_| before QueryVersion replies, triggering OnDisconnect();
    // non-retrying consumers (such as WebSockets, QUIC handshakes, and
    // NetworkContext::VerifyCert) survive and reply to QueryVersion, where we
    // re-evaluate against the current verify proc.
    client_request_.PauseReceiverUntilFlushCompletes(std::move(client_flush));
    client_request_.QueryVersion(base::BindOnce(
        &PendingVerifyRequest::OnPostFlush, weak_factory_.GetWeakPtr()));
  }

  // cert_verifier::mojom::CertVerifierRequest:
  void Complete(const net::CertVerifyResult& result,
                const int32_t net_error) override {
    // Upstream closes its sending pipe immediately after Complete(); detach
    // first so that close does not trigger OnDisconnect while waiting on JS
    // or a post-change flush.
    upstream_request_.reset();

    if (waiting_for_flush_) {
      upstream_result_.emplace(result, net_error);
      return;
    }

    EvaluateResult(result, net_error);
  }

 private:
  struct UpstreamResult {
    net::CertVerifyResult result;
    int32_t error;
  };

  void OnPostFlush(const uint32_t /*version*/) {
    waiting_for_flush_ = false;
    if (upstream_result_) {
      EvaluateResult(upstream_result_->result, upstream_result_->error);
    }
  }

  void EvaluateResult(const net::CertVerifyResult& result,
                      const int32_t net_error) {
    const CertVerifyProc proc = service_->GetCertVerifyProc();
    if (!proc || !result.verified_cert) {
      client_request_->Complete(result, net_error);
      service_->RemovePendingRequest(this);
      return;
    }

    if (!upstream_result_) {
      upstream_result_.emplace(result, net_error);
    }

    VerifyRequestParams verify_params;
    verify_params.hostname = hostname_;
    verify_params.default_result = net::ErrorToString(upstream_result_->error);
    verify_params.error_code = upstream_result_->error;
    verify_params.certificate = certificate_;
    verify_params.validated_certificate =
        upstream_result_->result.verified_cert;
    verify_params.is_issued_by_known_root =
        upstream_result_->result.is_issued_by_known_root;

    auto callback = mojo::WrapCallbackWithDropHandler(
        base::BindOnce(&PendingVerifyRequest::OnClientResponse,
                       weak_factory_.GetWeakPtr()),
        base::BindOnce(&PendingVerifyRequest::OnDisconnect,
                       weak_factory_.GetWeakPtr()));

    // |proc.Run| may invoke |callback| synchronously, call
    // setCertificateVerifyProc() (invalidating |weak_factory_|), or tear down
    // |service_|. Do not access |this| after this call.
    proc.Run(verify_params, std::move(callback));
  }

  void OnClientResponse(const int error_from_client) {
    DCHECK(upstream_result_);
    if (error_from_client == net::ERR_ABORTED) {
      client_request_->Complete(upstream_result_->result,
                                upstream_result_->error);
    } else {
      const int sanitized_error = SanitizeClientError(error_from_client);
      net::CertVerifyResult result;
      result.verified_cert = upstream_result_->result.verified_cert;
      result.cert_status = MapNetErrorToCertStatus(sanitized_error);
      client_request_->Complete(result, sanitized_error);
    }
    service_->RemovePendingRequest(this);
  }

  void OnDisconnect() { service_->RemovePendingRequest(this); }

  const raw_ptr<ProxyingCertVerifierService> service_;
  const std::string hostname_;
  const scoped_refptr<net::X509Certificate> certificate_;
  mojo::Remote<cert_verifier::mojom::CertVerifierRequest> client_request_;
  mojo::Receiver<cert_verifier::mojom::CertVerifierRequest> upstream_request_{
      this};
  std::optional<UpstreamResult> upstream_result_;
  bool waiting_for_flush_ = false;
  base::WeakPtrFactory<PendingVerifyRequest> weak_factory_{this};
};

// static
void ProxyingCertVerifierService::SetPendingNetworkContextService(
    base::WeakPtr<NetworkContextService> service) {
  static base::NoDestructor<CertVerifierServiceFactoryInterceptor> interceptor;
  interceptor->Arm(std::move(service));
}

ProxyingCertVerifierService::ProxyingCertVerifierService(
    NetworkContextService* const network_context_service,
    mojo::PendingReceiver<cert_verifier::mojom::CertVerifierService>
        service_receiver,
    mojo::PendingRemote<cert_verifier::mojom::CertVerifierServiceClient> client,
    mojo::PendingRemote<cert_verifier::mojom::CertVerifierService>
        upstream_service,
    mojo::PendingReceiver<cert_verifier::mojom::CertVerifierServiceClient>
        upstream_client_receiver)
    : network_context_service_(network_context_service),
      client_(std::move(client)),
      upstream_service_(std::move(upstream_service)),
      upstream_client_receiver_(this, std::move(upstream_client_receiver)),
      service_receiver_(this, std::move(service_receiver)) {
  // base::Unretained is safe because |this| owns both Mojo endpoints.
  service_receiver_.set_disconnect_handler(base::BindOnce(
      &ProxyingCertVerifierService::OnDisconnect, base::Unretained(this)));
  upstream_service_.set_disconnect_handler(base::BindOnce(
      &ProxyingCertVerifierService::OnDisconnect, base::Unretained(this)));
}

ProxyingCertVerifierService::~ProxyingCertVerifierService() = default;

void ProxyingCertVerifierService::OnCertVerifyProcChanged() {
  change_flush_weak_factory_.InvalidateWeakPtrs();
  if (!client_.is_bound() || !client_.is_connected()) {
    waiting_for_change_flush_ = false;
    pending_requests_.clear();
    return;
  }
  client_->OnCertVerifierChanged();
  waiting_for_change_flush_ = true;
  client_.QueryVersion(
      base::BindOnce(&ProxyingCertVerifierService::OnChangeFlushComplete,
                     change_flush_weak_factory_.GetWeakPtr()));
  for (const auto& request : pending_requests_) {
    request->OnCertVerifyProcChanged(client_.FlushAsync());
  }
}

void ProxyingCertVerifierService::EnableNetworkAccess(
    mojo::PendingRemote<network::mojom::URLLoaderFactory> url_loader_factory,
    mojo::PendingRemote<cert_verifier::mojom::URLLoaderFactoryConnector>
        reconnector) {
  if (enable_network_access_called_) {
    mojo::ReportBadMessage("EnableNetworkAccess was already called");
    return;
  }
  enable_network_access_called_ = true;
  upstream_service_->EnableNetworkAccess(std::move(url_loader_factory),
                                         std::move(reconnector));
}

void ProxyingCertVerifierService::Verify(
    const net::CertVerifier::RequestParams& params,
    const net::NetLogSource& net_log_source,
    mojo::PendingRemote<cert_verifier::mojom::CertVerifierRequest>
        cert_verifier_request) {
  auto request = std::make_unique<PendingVerifyRequest>(
      this, params.hostname(), params.certificate(),
      std::move(cert_verifier_request));
  auto* const request_ptr = request.get();
  pending_requests_.insert(std::move(request));
  request_ptr->Start(upstream_service_.get(), params, net_log_source);
  if (waiting_for_change_flush_ && client_.is_bound() &&
      client_.is_connected()) {
    request_ptr->OnCertVerifyProcChanged(client_.FlushAsync());
  }
}

void ProxyingCertVerifierService::Verify2QwacBinding(
    const std::string& binding,
    const std::string& hostname,
    const scoped_refptr<net::X509Certificate>& tls_cert,
    const net::NetLogSource& net_log_source,
    Verify2QwacBindingCallback callback) {
  upstream_service_->Verify2QwacBinding(
      binding, hostname, tls_cert, net_log_source,
      mojo::WrapCallbackWithDefaultInvokeIfNotRun(std::move(callback),
                                                  nullptr));
}

void ProxyingCertVerifierService::SetConfig(
    const net::CertVerifier::Config& config) {
  upstream_service_->SetConfig(config);
}

void ProxyingCertVerifierService::OnCertVerifierChanged() {
  if (client_.is_bound() && client_.is_connected()) {
    client_->OnCertVerifierChanged();
  }
}

void ProxyingCertVerifierService::OnDisconnect() {
  network_context_service_->RemoveCertVerifierService(this);
}

void ProxyingCertVerifierService::OnChangeFlushComplete(
    const uint32_t /*version*/) noexcept {
  waiting_for_change_flush_ = false;
}

void ProxyingCertVerifierService::RemovePendingRequest(
    const PendingVerifyRequest* const request) {
  const auto it = pending_requests_.find(request);
  CHECK(it != pending_requests_.end());
  pending_requests_.erase(it);
}

CertVerifyProc ProxyingCertVerifierService::GetCertVerifyProc() const {
  return network_context_service_->cert_verify_proc();
}

}  // namespace electron
