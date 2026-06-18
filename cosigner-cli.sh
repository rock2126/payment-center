#!/bin/bash -e

if [[ "$(uname -s)" == "Darwin" ]]; then
    echo "Not Supported on MacOS"
    exit 0
fi

CLI_VERSION="1.0.5"

DEFAULT_IMAGE_VERSION="2.1.3"
CO_SIGNER_CONTAIN_NAME=safeheron-api-cosigner
MYSQL_CONTAIN_NAME=safeheron-api-cosigner-db
DEFAULT_COSIGNER_PORT=9999
NETWORK_NAME="safeheron"
DOCKER_COMPOSE_YAML="docker-compose-cosigner.yml"

TIME=$(date '+%Y%m%d%H%M%S')
MILLS=$(date +%s%3N)
IMAGE_NAME="registry.gitlab.com/safeheron-cosigner/api-cosigner/safeheron-apicosigner"
DEFAULT_ENV_FILE_PATH=".env"
SECRET_MIGRATE_FILE_PATH="./secret_migrate"
INNER_SHELL_EXC="bash cosigner"
USERNAME="safeheron-cli"
PASSWORD="glpat-K0-RgEVqREqtDDm9Y8cpcWM6MQpvOjEKdTpmdXpycw8.01.171vqbble"

ENABLE_HASH_VERIFICATION=true
declare -A VERSION_HASH_MAP=(
    ["2.0.0"]="63ecbc04eb8b44abb1f13a856d6407910b1afad009a74874c1f8a8ec6cc65f90"
    ["2.0.1"]="eef9b0681747fa85e90eef5f0d0f701821ba5e4c5fbedc9fbc64ba28a3ee344e"
    ["2.0.2"]="51a6af299a259fe3579cd2d048376f12296645e141f424f3bb98cb57b87c3a24"
    ["2.0.3"]="f8793894345960212c84397fda66dda0873851bd4fe8bb54cec4042975dd7c82"
    ["2.0.4"]="7236552cd1c58bb277be2972fdaf708918d2361f9154921ee1fc857ac6088a2d"
    ["2.0.5"]="ac3954a1c1d111259e871fb84688c1e5cdcebb01b4815e7a89acc5c88a904a7d"
    ["2.0.6"]="8ab3ce418a3b690c362ff5deb354982b253b4e26817779829d631f9d00b344a6"
    ["2.0.7"]="9a70ee49665ce53bb32d0477f0f34c553456de04f94b3a60a2c86661fcc444f8"
    ["2.0.8"]="79d58f92d49c0cc855b207068d3d9bd2fdfdfffa92efec41dff04ade8b882a0c"
    ["2.1.0"]="b8b23abef8403bd06ebb055a3a60426089a032e6c03846b41ccd0e7e76f32f1a"
    ["2.1.1"]="06509c3e9075e6b7f3c972abfad41e83844e9677dbf41f68ec34d2dbc59e01a9"
    ["2.1.2"]="ccb94b022a18d3c6778e553f50602c87e244cf8c317bf97607c8ed572a294780"
    ["2.1.3"]="fc428a457ae1736b1ff3f02bb07bc30533a84e12a2310ed156044413d98da7f6"
)

exec_cosigner() {
    docker exec -it $CO_SIGNER_CONTAIN_NAME /bin/bash -c "$*"
}

check_root() {
    if [[ $(id -u) -eq 0 ]]; then
        return 0
    else
        echo "It must be run as root"
        exit 1
    fi
}

check_getopt() {
    if [[ $(getopt test &>/dev/null) -eq 0 ]]; then
        return 0
    else
        echo "The 'optget' is not installed"
        exit 1
    fi
}

check_docker() {
    docker -v &>/dev/null
    if [[ $? -eq 0 ]]; then
        return 0
    else
        return 1
    fi
}

check_docker_compose_v1() {
    docker-compose -v &>/dev/null
    if [[ $? -eq 0 ]]; then
        return 0
    else
        return 1
    fi
}

check_docker_compose_v2() {
    docker compose --help | grep -q "\-f" &>/dev/null
    if [[ $? -eq 0 ]]; then
        return 0
    else
        return 1
    fi
}

get_docker_compose_version() {
    if check_docker_compose_v1; then
        echo "v1"
    elif check_docker_compose_v2; then
        echo "v2"
    else
        echo "Docker compose is not running."
        exit 1
    fi
}

docker_login() {
    echo "Log in to the docker registry."
    docker_login=$(echo ${PASSWORD} | docker login -u ${USERNAME} --password-stdin registry.gitlab.com 2>&1) ||
        {
            case "$docker_login" in
            *"unauthorized"*)
                echo "Failed to log in to the Docker image repository. The token may have expired. Please download the new CLI from safeheron web console."
                ;;
            *"no such host"*)
                echo "Cannot reach 'https://registry.gitlab.com'. Check your internet connection."
                ;;
            *)
                echo "Failed to log in to the Docker repository for an unknown reason.
[ERROR LOG]: $docker_login"
                ;;
            esac
            exit 1
        }
    echo "Successfully logged in to the Docker registry!"
}

install_docker_v2() {
    if [[ $(uname -r) == *"amzn2023.x86_64"* ]]; then
        yum -y update && yum -y install docker
        systemctl start docker
        systemctl enable docker
    else
        curl -fsSL https://get.docker.com -o get-docker.sh
        sh ./get-docker.sh && rm -f ./get-docker.sh
        systemctl start docker.service
        systemctl enable docker.service
    fi
}

install_docker_compose() {
    mkdir -p /usr/local/lib/docker/cli-plugins
    DOCKER_COMPOSE_VERSION=$(wget -qO- -t1 -T2 "https://api.github.com/repos/docker/compose/releases/latest" | grep "tag_name" | head -n 1 | awk -F ":" '{print $2}' | sed 's/\"//g;s/,//g;s/ //g')
    curl -SL https://github.com/docker/compose/releases/download/${DOCKER_COMPOSE_VERSION}/docker-compose-linux-x86_64 -o /usr/local/lib/docker/cli-plugins/docker-compose
    chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
}

check_co_signer_runing() {
    docker ps | grep -q "${CO_SIGNER_CONTAIN_NAME}" >/dev/null
    if [[ $? -eq 0 ]]; then
        return 0
    else
        return 1
    fi
}

enable_co_signer() {
    if [[ "v1" == "${1}" ]]; then
        docker-compose -f ./$DOCKER_COMPOSE_YAML up -d
    elif [[ "v2" == "${1}" ]]; then
        docker compose -f ./$DOCKER_COMPOSE_YAML up -d
    fi
}

stop_co_signer() {
    if [[ "v1" == "${1}" ]]; then
        docker-compose -f ./$DOCKER_COMPOSE_YAML stop
    elif [[ "v2" == "${1}" ]]; then
        docker compose -f ./$DOCKER_COMPOSE_YAML stop
    fi
}

restart_co_signer() {
    if [[ "v1" == "${1}" ]]; then
        docker-compose -f ./$DOCKER_COMPOSE_YAML restart
    elif [[ "v2" == "${1}" ]]; then
        docker compose -f ./$DOCKER_COMPOSE_YAML restart
    fi
}

create_docker_compose_yml() {
    cat - <<EOF >$DOCKER_COMPOSE_YAML
services:
  api_cosigner:
    image: ${IMAGE_NAME}:${1}
    container_name: ${CO_SIGNER_CONTAIN_NAME}
    logging:
      driver: "json-file"
      options:
        max-size: "100m"
        max-file: "12"
    env_file:
      - ./${2}
    volumes:
      - ./logs:/opt/logs
    networks:
      - $NETWORK_NAME
    ports:
      - "$DEFAULT_COSIGNER_PORT:9999"
    restart: ${3}
networks:
  $NETWORK_NAME:
    driver: bridge
EOF
}

create_docker_compose_with_mysql_yml() {
    cat - <<EOF >$DOCKER_COMPOSE_YAML
services:
  mysql:
    image: mysql:8.0.33
    container_name: ${MYSQL_CONTAIN_NAME}
    logging:
      driver: "json-file"
      options:
        max-size: "100m"
        max-file: "12"
    environment:
      - LANG=C.UTF-8
      - MYSQL_ROOT_PASSWORD=safeheron_co_signer_password
      - MYSQL_DATABASE=safeheron_gm_mpc_client_api
    healthcheck:
      test: mysqladmin ping -h 127.0.0.1 -u root --password=safeheron_co_signer_password
      start_period: 5s
      interval: 5s
      timeout: 5s
      retries: 55
    command:
      --character-set-server=utf8mb4
      --collation-server=utf8mb4_general_ci
      --explicit_defaults_for_timestamp=true
      --lower_case_table_names=1
      --max_allowed_packet=128M
      --sql-mode=STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION,NO_ZERO_DATE,NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO
    volumes:
      - ./database/lib:/var/lib/mysql
    networks:
      - $NETWORK_NAME
    restart: ${3}
  api_cosigner:
    image: ${IMAGE_NAME}:${1}
    container_name: ${CO_SIGNER_CONTAIN_NAME}
    logging:
      driver: "json-file"
      options:
        max-size: "100m"
        max-file: "12"
    depends_on:
      mysql:
        condition: service_healthy
    env_file:
      - ./${2}
    environment:
      - MYSQL_URL=jdbc:mysql://$MYSQL_CONTAIN_NAME:3306/safeheron_gm_mpc_client_api?useUnicode=true&characterEncoding=utf-8&useSSL=false&allowPublicKeyRetrieval=true
      - MYSQL_USER=root
      - MYSQL_PASSWORD=safeheron_co_signer_password
    volumes:
      - ./logs:/opt/logs
    networks:
      - $NETWORK_NAME
    ports:
      - "$DEFAULT_COSIGNER_PORT:9999"
    restart: ${3}
networks:
  $NETWORK_NAME:
    driver: bridge
EOF
}

check_image_hash() {
    if [[ -z "${VERSION_HASH_MAP[$2]}" ]]; then
        echo "Unknown Version: $2"
        exit 1
    fi
    IMAGE_HASH=$(docker inspect --format='{{index .RepoDigests 0}}' ${1}:${2} | sed 's/.*sha256://')
    if [[ "$IMAGE_HASH" != "${VERSION_HASH_MAP[$2]}" ]]; then
        echo "Cannot use unverified docker image, Hash: $IMAGE_HASH"
        exit 1
    fi
}

usage() {
    echo -e "Safeheron API Co-Signer CLI ${CLI_VERSION}"
    echo ""
    echo "USAGE"
    echo "  ./cosigner [COMMAND]"
    echo ""
    echo "COMMANDS"
    echo "  setup                   Install Docker and Docker Compose for running the API Co-Signer."
    echo "  migrate                 Automatic configuration migration to help you quickly upgrade the API Co-Signer from version 1.x to 2.x."
    echo "  start                   Start the API Co-Signer."
    echo "  view-activation-code    View the API Co-Signer activation code in text or QR code image format."
    echo "  stop                    Stop the API  Co-Signer."
    echo "  restart                 Restart the API Co-Signer."
    echo "  logs                    View the logs of the API Co-Signer."
    echo "  status                  Check the running status of the API Co-Signer."
    echo "  callback-sync           Download and apply the latest Callback configuration from the Safeheron platform."
    echo "  callback-view           View the Callback configuration currently used by the API Co-Signer."
    echo "  callback-test           This is used to verify the connectivity between the API Co-Signer and the Approval Callback Service."
    echo "  export-public-key       Export the public key of the API Co-Signer for use during the deployment of the Callback service."
    echo "  version                 View the versions of the Safeheron API Co-Signer CLI and API Co-Signer."
    echo "  help                    View the usage of the Safeheron API Co-Signer CLI."
}

setup() {
    if ! check_docker; then
        echo "Installing Docker…"
        install_docker_v2
        if [[ $? -eq 0 ]]; then
            echo "Docker installed successfully. "
        else
            echo "Docker installation failed, please try again."
            exit 1
        fi
    else
        echo "Docker is already installed."
    fi
    if ! check_docker_compose_v1; then
        if ! check_docker_compose_v2; then
            echo "Installing Docker Compose…"
            install_docker_compose
            if [[ $? -eq 0 ]]; then
                echo "Docker Compose installed successfully. "
            else
                echo "Docker Compose installation failed, please try again."
                exit 1
            fi
        else
            echo "Docker Compose is already installed."
        fi
    else
        echo "Docker Compose is already installed."
    fi
    docker_login
}

migrate() {
    ENV_FILE_PATH=${DEFAULT_ENV_FILE_PATH}
    if [[ -n ${1} ]]; then
        ARGS=$(getopt -o "f:" --long "config-file:" -- "$@")
        if [ $? -ne 0 ]; then
            echo "Failed to parse params."
            echo "Migration encountered an issue, Please contact Safeheron Support for help."
            exit 1
        fi
        eval set -- "$ARGS"
        if [[ "--" == "$1" ]]; then
            echo "The provided arguments are incorrect, or the version of getopt is not supported."
            echo "Migration encountered an issue, Please contact Safeheron Support for help."
            exit 1
        fi
        while true; do
            case "$1" in
            -f | --config-file)
                ENV_FILE_PATH=${2}
                shift 2
                ;;
            --)
                shift
                break
                ;;
            *)
                echo "Invalid option: $1"
                break
                ;;
            esac
        done
    fi
    if [[ ! -e "/opt/mpc/docker-compose.yml" ]]; then
        echo "No 1.x version files or configurations detected, no configuration data migration is required."
        exit 1
    fi
    VAULT_FLAG=$(awk '/vaultFlag/ {print $2}' /opt/mpc/docker-compose.yml | awk '{gsub(/^"|"$/, ""); print}')
    if [[ -z ${VAULT_FLAG} && "true" == "$VAULT_FLAG" ]]; then
        echo "No longer supported types: VAULT"
        echo "Migration encountered an issue, Please contact Safeheron Support for help."
        exit 1
    fi
    ENV_FILE_CONTENT=""
    SECRETS_MANAGE_TYPE=$(awk '/secretsManagerType/ {print $2}' /opt/mpc/docker-compose.yml | awk '{gsub(/^"|"$/, ""); print}')
    KMS_TYPE=$(awk '/kmsType/ {print $2}' /opt/mpc/docker-compose.yml | awk '{gsub(/^"|"$/, ""); print}')
    MYSQL_URL=$(awk '/dbUrl/ {print $2}' /opt/mpc/docker-compose.yml)
    USED_AWS_SECRETS_MANAGER=false
    if [[ -z ${SECRETS_MANAGE_TYPE} || "non" == "${SECRETS_MANAGE_TYPE}" || "local" == "${SECRETS_MANAGE_TYPE}" ]]; then
        ENV_FILE_CONTENT="${ENV_FILE_CONTENT}
CONFIG_MODE=\"LOCAL_FILE\"
"
        MYSQL_USERNAME=$(awk '/dbUserName/ {print $2}' /opt/mpc/docker-compose.yml)
        MYSQL_PASSWORD=$(awk '/dbUserPwd/ {print $2}' /opt/mpc/docker-compose.yml)
        ENV_FILE_CONTENT="${ENV_FILE_CONTENT}
# Database Configuration
MYSQL_URL=${MYSQL_URL}
MYSQL_USER=${MYSQL_USERNAME}
MYSQL_PASSWORD=${MYSQL_PASSWORD}

# KMS Configuration"
        if [[ "aws" == "$KMS_TYPE" ]]; then
            AWS_KMS_ARN=$(awk '/awsKMSKey/ {print $2}' /opt/mpc/docker-compose.yml)
            AWS_ACCESS_KEY=""
            AWS_SECRET_KEY=""
            if [[ -e "/opt/safeheron/aws" ]]; then
                AWS_ACCESS_KEY="\"$(awk '/aws_access_key_id/ {print $3}' /opt/safeheron/aws)\""
                AWS_SECRET_KEY="\"$(awk '/aws_secret_access_key/ {print $3}' /opt/safeheron/aws)\""
            fi
            ENV_FILE_CONTENT="${ENV_FILE_CONTENT}
KMS_TYPE=\"AWSKMS\"
# The AWS access key ID to use.
AWS_ACCESS_KEY_ID=${AWS_ACCESS_KEY}
# The AWS secret access key to use.
AWS_SECRET_KEY=${AWS_SECRET_KEY}
# The AWS KMS ARN to use for encryption and decryption.
AWS_KMS_ARN=${AWS_KMS_ARN}"
        elif [[ "google" == "$KMS_TYPE" ]]; then
            if [[ ! -e "/opt/safeheron/google_auth.json" ]]; then
                echo "Not found GCP-AUTH-JSON."
                echo "Migration encountered an issue, Please contact Safeheron Support for help."
                exit 1
            fi
            GOOGLE_PROJECT=$(awk '/googleKMSProjectId/ {print $2}' /opt/mpc/docker-compose.yml)
            GOOGLE_REGION=$(awk '/googleKMSLocationId/ {print $2}' /opt/mpc/docker-compose.yml)
            GOOGLE_KEY_RING=$(awk '/googleKMSKeyRingId/ {print $2}' /opt/mpc/docker-compose.yml)
            GOOGLE_CRYPTO_KEY=$(awk '/googleKMSKeyId/ {print $2}' /opt/mpc/docker-compose.yml)
            GOOGLE_CREDS=\"$(base64 -w 0 -i /opt/safeheron/google_auth.json)\"
            ENV_FILE_CONTENT="${ENV_FILE_CONTENT}
KMS_TYPE=\"GCPKMS\"
# The GCP project ID to use
GOOGLE_PROJECT=${GOOGLE_PROJECT}
# The GoogleCreds json file，base64 format
GOOGLE_CREDS=${GOOGLE_CREDS}
# The GCP region/location where the key ring lives.
GOOGLE_REGION=${GOOGLE_REGION}
# The GCP CKMS key ring to use.
GOOGLE_KEYRING=${GOOGLE_KEY_RING}
# The GCP CKMS crypto key to use for encryption and decryption.
GOOGLE_CRYPTO_KEY=${GOOGLE_CRYPTO_KEY}"
        elif [[ "aliyun" == "$KMS_TYPE" ]]; then
            ALIYUN_CA_CERT_PATH=$(awk '/caCertPath/ {print $2}' /opt/mpc/docker-compose.yml | sed 's/^"\(.*\)"$/\1/')
            ALIYUN_ENDPOINT=$(awk '/endpoint/ {print $2}' /opt/mpc/docker-compose.yml)
            ALIYUN_KEY_ID=$(awk '/keyId/ {print $2}' /opt/mpc/docker-compose.yml)
            ALI_CLIENT_KEY_PATH=$(awk '/clientKeyFilePath/ {print $2}' /opt/mpc/docker-compose.yml | sed 's/^"\(.*\)"$/\1/')
            ALI_CLIENT_KEY_PASS=$(awk '/clientKeyPass/ {print $2}' /opt/mpc/docker-compose.yml)
            if [[ ! -e $ALIYUN_CA_CERT_PATH ]]; then
                echo "Not found ALI-CA-CERT."
                echo "Migration encountered an issue, Please contact Safeheron Support for help."
                exit 1
            fi
            if [[ ! -e $ALI_CLIENT_KEY_PATH ]]; then
                echo "Not found ALI-KMS-CLIENT-KEY."
                echo "Migration encountered an issue, Please contact Safeheron Support for help."
                exit 1
            fi
            ENV_FILE_CONTENT="${ENV_FILE_CONTENT}
KMS_TYPE=\"ALIKMS\"
# The CA_CERT file，base64 encoded
ALI_CA_CERT=\"$(base64 -w 0 -i ${ALIYUN_CA_CERT_PATH})\"
ALI_ENDPOINT=${ALIYUN_ENDPOINT}
ALI_KEY_ID=${ALIYUN_KEY_ID}
# The CLIENT_KEY file，base64 encoded
ALI_CLIENT_KEY=\"$(base64 -w 0 -i ${ALI_CLIENT_KEY_PATH})\"
ALI_CLIENT_KEY_PASS=${ALI_CLIENT_KEY_PASS}"
        fi
    elif [[ "awsSM" == "${SECRETS_MANAGE_TYPE}" ]]; then
        AWS_SECRET_REGION=$(awk '/awsSecretRegion/ {print $2}' /opt/mpc/docker-compose.yml)
        if [[ -e "/opt/safeheron/aws" ]]; then
            AWS_ACCESS_KEY="\"$(awk '/aws_access_key_id/ {print $3}' /opt/safeheron/aws)\""
            AWS_SECRET_KEY="\"$(awk '/aws_secret_access_key/ {print $3}' /opt/safeheron/aws)\""
        fi
        ENV_FILE_CONTENT="
CONFIG_MODE=\"AWS_SECRET_MANAGER\"

# The region where the Secret is located
AWS_SECRET_REGION=${AWS_SECRET_REGION}
# Secret name, must start with \"secret/\"
AWS_SECRET_NAME=\"secret/safeheron-mpc-client\"
AWS_ACCESS_KEY_ID=${AWS_ACCESS_KEY}
AWS_SECRET_KEY=${AWS_SECRET_KEY}
"
        SECRET_MIGRATE_FILE_CONTENT="MYSQL_URL: ${MYSQL_URL}
MYSQL_USER: {Same value as spring.datasource.username key}
MYSQL_PASSWORD: {Same value as spring.datasource.password key}"
        if [[ "aws" == "$KMS_TYPE" ]]; then
            SECRET_MIGRATE_FILE_CONTENT="${SECRET_MIGRATE_FILE_CONTENT}
KMS_TYPE: \"AWSKMS\"
AWS_KMS_ARN: {Same value as kms.aws.arn key}"
        elif [[ "google" == "$KMS_TYPE" ]]; then
            if [[ ! -e "/opt/safeheron/google_auth.json" ]]; then
                echo "Not found GCP-AUTH-JSON."
                echo "Migration encountered an issue, Please contact Safeheron Support for help."
                exit 1
            fi
            GOOGLE_CREDS=\"$(base64 -w 0 -i /opt/safeheron/google_auth.json)\"
            SECRET_MIGRATE_FILE_CONTENT="${SECRET_MIGRATE_FILE_CONTENT}
KMS_TYPE: \"GCPKMS\"
GOOGLE_PROJECT: {Same value as kms.google.project-id key}
GOOGLE_CREDS: ${GOOGLE_CREDS}
GOOGLE_REGION: {Same value as kms.google.location-id key}
GOOGLE_KEYRING: {Same value as kms.google.key-ring-id key}
GOOGLE_CRYPTO_KEY: {Same value as kms.google.key-id key}"
        elif [[ "aliyun" == "$KMS_TYPE" ]]; then
            SECRET_MIGRATE_FILE_CONTENT="${SECRET_MIGRATE_FILE_CONTENT}
KMS_TYPE: \"ALIKMS\"
ALI_KEY_ID: {Same value as kms.aliyun.keyId key}
ALI_CA_CERT: {To complete the migration, please contact Safeheron support.}
ALI_ENDPOINT: {Same value as kms.aliyun.endpoint key}
ALI_CLIENT_KEY: {To complete the migration, please contact Safeheron support.}
ALI_CLIENT_KEY_PASS: {Same value as kms.aliyun.clientKeyPass key}"
        fi
        cat - <<EOF >${SECRET_MIGRATE_FILE_PATH}
${SECRET_MIGRATE_FILE_CONTENT}
EOF
        USED_AWS_SECRETS_MANAGER=true
    else
        echo "No longer supported types: ${SECRETS_MANAGE_TYPE}"
        echo "Migration encountered an issue, Please contact Safeheron Support for help."
        exit 1
    fi
    CALLBACK_VERSION="v1"
    USING_OLD_CALLBACK_ALG=$(awk '/usingOldEncAlg/ {print $2}' /opt/mpc/docker-compose.yml)
    if [[ -n $USING_OLD_CALLBACK_ALG && "\"false\"" == "${USING_OLD_CALLBACK_ALG}" ]]; then
        CALLBACK_VERSION="v2"
    fi
    ENV_FILE_CONTENT="${ENV_FILE_CONTENT}
# Callback version.
# Refer https://docs.safeheron.com/api/en.html#Approval%20Callback%20Service to view version information.
# Versions are incompatible—assess the impact before modifying this configuration.
# Contact Safeheron Support for help if needed.
CALLBACK_VERSION=\"$CALLBACK_VERSION\""
    if [[ -e ${ENV_FILE_PATH} ]]; then
        mv ${ENV_FILE_PATH} "${ENV_FILE_PATH}_${MILLS}.bak"
    fi
    cat - <<EOF >${ENV_FILE_PATH}
${ENV_FILE_CONTENT}
EOF
    echo "Migration completed. Configuration saved at the following path: ${ENV_FILE_PATH}"
    if [[ "true" == "$USED_AWS_SECRETS_MANAGER" ]]; then
        echo "Important: Configure the Key/value in the secret_migrate file to AWS Secrets Manager"
    fi
}

start() {
    if ! check_docker; then
        echo "Docker is not running."
        exit 1
    fi
    DOCKER_COMPOSE_VERSION=$(get_docker_compose_version)
    ENV_FILE_PATH=${DEFAULT_ENV_FILE_PATH}
    IMAGE_VERSION=${DEFAULT_IMAGE_VERSION}
    ENABLE_MYSQL=false
    AUTO_RESTART="always"
    if [[ -n ${1} ]]; then
        ARGS=$(getopt -o "f:,v:,d,n" --long "config-file:,image-version:,enable-mysql,no-reboot" -- "$@")
        if [ $? -ne 0 ]; then
            exit 1
        fi
        eval set -- "$ARGS"
        if [[ "--" == "$1" ]]; then
            echo "The provided arguments are incorrect, or the version of getopt is not supported."
            exit 1
        fi
        while true; do
            case "$1" in
            -f | --config-file)
                ENV_FILE_PATH=${2}
                shift 2
                ;;
            -v | --image-version)
                IMAGE_VERSION=${2}
                shift 2
                ;;
            -d | --enable-mysql)
                ENABLE_MYSQL=true
                shift
                ;;
            -n | --no-reboot)
                AUTO_RESTART="none"
                shift
                ;;
            --)
                shift
                break
                ;;
            *)
                echo "Invalid option: $1"
                break
                ;;
            esac
        done
    fi
    if [[ ! -e "$ENV_FILE_PATH" ]]; then
        echo "File not found: $ENV_FILE_PATH"
        exit 1
    fi
    if $ENABLE_MYSQL; then
        create_docker_compose_with_mysql_yml $IMAGE_VERSION $ENV_FILE_PATH $AUTO_RESTART
    else
        create_docker_compose_yml $IMAGE_VERSION $ENV_FILE_PATH $AUTO_RESTART
    fi
    if ! docker image inspect "${IMAGE_NAME}:${IMAGE_VERSION}" >/dev/null 2>&1; then
        docker_login
        docker pull ${IMAGE_NAME}:${IMAGE_VERSION}
    fi
    if $ENABLE_HASH_VERIFICATION; then
        check_image_hash $IMAGE_NAME $IMAGE_VERSION
    fi
    echo "The API Co-Signer is about to start."
    enable_co_signer $DOCKER_COMPOSE_VERSION
}

stop() {
    if ! check_docker; then
        echo "Docker is not running."
        exit 1
    fi
    DOCKER_COMPOSE_VERSION=$(get_docker_compose_version)
    if check_co_signer_runing; then
        stop_co_signer $DOCKER_COMPOSE_VERSION
    fi
}

restart() {
    if ! check_docker; then
        echo "Docker is not running."
        exit 1
    fi
    DOCKER_COMPOSE_VERSION=$(get_docker_compose_version)
    if check_co_signer_runing; then
        restart_co_signer $DOCKER_COMPOSE_VERSION
    else
        enable_co_signer $DOCKER_COMPOSE_VERSION
    fi
}

logs() {
    if ! check_docker; then
        echo "Docker is not running."
        exit 1
    fi
    FOLLOW=""
    TAIL=""
    SAVE=""
    if [[ -n ${1} ]]; then
        ARGS=$(getopt -o "f,n:,s" --long "follow,tail:,save" -- "$@")
        if [ $? -ne 0 ]; then
            exit 1
        fi
        eval set -- "$ARGS"
        if [[ "--" == "$1" ]]; then
            echo "The provided arguments are incorrect, or the version of getopt is not supported."
            exit 1
        fi
        while true; do
            case "$1" in
            -f | --follow)
                if [[ -n "$SAVE" ]]; then
                    echo "The '-f'/'--follow' and '-s'/'--save' options cannot be used simultaneously."
                    exit 1
                fi
                FOLLOW=" -f "
                shift
                ;;
            -n | --tail)
                NUM=${2}
                TAIL=" --tail $NUM "
                shift 2
                ;;
            -s | --save)
                if [[ -n "$FOLLOW" ]]; then
                    echo "The '-f'/'--follow' and '-s'/'--save' options cannot be used simultaneously."
                    exit 1
                fi
                SAVE=" >>${TIME}_apicosigner.log 2>&1"
                shift
                ;;
            --)
                shift
                break
                ;;
            *)
                echo "Invalid option: $1"
                break
                ;;
            esac
        done
    fi
    CMD_STR="docker logs ${TAIL} ${FOLLOW} ${CO_SIGNER_CONTAIN_NAME} ${SAVE}"
    eval $CMD_STR
}

callback-sync() {
    exec_cosigner "$INNER_SHELL_EXC callback_sync"
}

callback-view() {
    exec_cosigner "$INNER_SHELL_EXC callback_view"
}

callback-test() {
    exec_cosigner "$INNER_SHELL_EXC callback_test"
}

export-public-key() {
    exec_cosigner "$INNER_SHELL_EXC export_public_key"
}

view-activation-code() {
    if [[ $(exec_cosigner "$INNER_SHELL_EXC check_security_certificate_exist") -eq 0 ]]; then
        exec_cosigner "$INNER_SHELL_EXC view_activation_code"
    else
        echo "The activation QR code is being generated, please wait a moment."
    fi
}

status() {
    exec_cosigner "$INNER_SHELL_EXC status"
}

version() {
    exec_cosigner "$INNER_SHELL_EXC version $CLI_VERSION"
}

check_root
check_getopt
COMMAND=${1}
case ${COMMAND} in
setup)
    #setup
    shift
    setup
    ;;
migrate)
    #migrate
    shift
    migrate $*
    ;;
start)
    #start
    shift
    start $*
    ;;
stop)
    #stop
    shift
    stop
    ;;
restart)
    #restart
    shift
    restart
    ;;
callback-sync)
    #callback-sync
    shift
    callback-sync
    ;;
callback-view)
    #callback-view
    shift
    callback-view
    ;;
callback-test)
    #callback-test
    shift
    callback-test
    ;;
export-public-key)
    #export-public-key
    shift
    export-public-key
    ;;
view-activation-code)
    #status
    shift
    view-activation-code
    ;;
logs)
    #logs
    shift
    logs $*
    ;;
status)
    #status
    shift
    status
    ;;
version)
    #version
    shift
    version
    ;;
help)
    #help
    shift
    usage
    ;;
*)
    echo "Unsupported operation: ${1}"
    ;;
esac
