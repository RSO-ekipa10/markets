{{/* Name shared by the Deployment, Service, ConfigMap and the test pod. */}}
{{- define "markets.name" -}}
{{- trimSuffix "-" (trunc 63 .Release.Name) -}}
{{- end -}}

{{/* ConfigMap of the runtime file. */}}
{{- define "markets.runtimeName" -}}
{{- printf "%s-runtime" (trimSuffix "-" (trunc 55 .Release.Name)) -}}
{{- end -}}

{{- define "markets.runtimeDir" -}}
/etc/markets/runtime
{{- end -}}

{{- define "markets.matchLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* Part of the ConfigMap text, so of checksum/config: a reorder restarts the Pods. */}}
{{- define "markets.labels" -}}
{{ include "markets.matchLabels" . }}
app.kubernetes.io/version: {{ quote (trimSuffix "-" (trunc 63 .Values.image.tag)) }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{/* Trading's internal API, the port that is not routed by the gateway. */}}
{{- define "markets.tradingEndpoint" -}}
{{- printf "http://%s:%v" .Values.trading.host .Values.trading.port -}}
{{- end -}}

{{/* The port in tracing.endpoint, or the usual one of its scheme: the NetworkPolicy opens the port the traces go to. */}}
{{- define "markets.tracesPort" -}}
{{- $url := urlParse .Values.tracing.endpoint -}}
{{- regexFind ":[0-9]+$" $url.host | trimPrefix ":" | default (ternary "443" "80" (eq $url.scheme "https")) -}}
{{- end -}}

{{- define "markets.image" -}}
{{ .Values.image.repository }}:{{ .Values.image.tag }}{{ if .Values.image.digest }}@{{ .Values.image.digest }}{{ end }}
{{- end -}}

{{/* A container that may not escalate, write to its image or keep any capability. */}}
{{- define "markets.lockedDown" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop:
    - ALL
{{- end -}}
