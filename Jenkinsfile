// Hax Jenkins — deploy-only pipeline for Xeda Ads WhatsApp broadcaster.
//
// Port map (single profile, main only):
//   service  role                 host port  container port  credential ID
//   web      UI + API             6042       6042            xeda-ads-env (Secret file)
//
// Lint / syntax / commit-message checks run in Husky pre-commit on the developer
// machine — this pipeline deliberately skips them and only builds + deploys.
// Campaign files live in the named volume xeda-ads-data so a scheduled send
// survives container replacement.

pipeline {
  agent any

  options {
    timestamps()
    disableConcurrentBuilds()
    timeout(time: 45, unit: 'MINUTES')
    skipDefaultCheckout()
    // Keep build history — no short buildDiscarder.
  }

  environment {
    DOCKER_BUILDKIT = '1'
    APP_IMAGE = 'xeda-ads'
    APP_CONTAINER = 'xeda-ads'
    APP_VOLUME = 'xeda-ads-data'
    APP_HOST_PORT = '6042'
    APP_CONTAINER_PORT = '6042'
    APP_ENV_CREDENTIAL_ID = 'xeda-ads-env'
  }

  stages {
    stage('Prepare Workspace') {
      steps {
        sh '''
          set -e
          # Reclaim root-owned leftovers from prior docker runs so the wipe cannot fail.
          docker run --rm -v "$PWD":/w -w /w alpine:3.20 \
            chown -R "$(id -u):$(id -g)" /w 2>/dev/null || true
        '''
        script {
          try {
            cleanWs(deleteDirs: true, disableDeferredWipeout: true, notFailBuild: false)
          } catch (err) {
            echo "cleanWs unavailable or failed; falling back to shell wipe: ${err}"
            sh 'find . -mindepth 1 -maxdepth 1 -exec rm -rf {} +'
          }
        }
        checkout scm
        script {
          env.GIT_SHORT_SHA = sh(script: 'git rev-parse --short HEAD', returnStdout: true).trim()
        }
        echo "Branch: ${env.BRANCH_NAME ?: '(single-branch job)'}"
        echo "Revision: ${env.GIT_SHORT_SHA}"
        echo "Host port: ${env.APP_HOST_PORT}"
      }
    }

    stage('Build Image') {
      when {
        anyOf {
          expression { env.BRANCH_NAME == null }
          branch 'main'
        }
      }
      steps {
        sh '''#!/bin/bash
set -euo pipefail
docker build \
  -t "${APP_IMAGE}:${BUILD_NUMBER}" \
  -t "${APP_IMAGE}:latest" \
  .
'''
      }
    }

    stage('Deploy') {
      when {
        anyOf {
          expression { env.BRANCH_NAME == null }
          branch 'main'
        }
      }
      steps {
        withCredentials([file(credentialsId: env.APP_ENV_CREDENTIAL_ID, variable: 'APP_ENV_FILE')]) {
          // Runtime env via --env-file (literal parse by Docker). Never `source` the file.
          sh '''#!/bin/bash
set -euo pipefail
if [ ! -f "$APP_ENV_FILE" ]; then
  echo "Missing env credential file for ${APP_ENV_CREDENTIAL_ID}"
  exit 1
fi

need_key() {
  local key="$1"
  if ! grep -Eq "^${key}=.+" "$APP_ENV_FILE"; then
    echo "Credential ${APP_ENV_CREDENTIAL_ID} is missing ${key}"
    exit 1
  fi
}

need_key APP_USER
need_key APP_PASSWORD
need_key WHATSAPP_TOKEN
need_key WHATSAPP_PHONE_NUMBER_ID
need_key WHATSAPP_WABA_ID

echo "=== Env-file key names in credential ${APP_ENV_CREDENTIAL_ID} ==="
grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$APP_ENV_FILE" | cut -d= -f1 | sort || true

docker volume create "$APP_VOLUME" >/dev/null
docker rm -f "$APP_CONTAINER" 2>/dev/null || true

# Loopback only: Docker-published ports bypass ufw, and the public path must go through nginx.
# The named volume keeps photos, contacts, and the schedule across deploys.
docker run -d \
  --name "$APP_CONTAINER" \
  --restart unless-stopped \
  --env-file "$APP_ENV_FILE" \
  -e PORT="${APP_CONTAINER_PORT}" \
  -e HOST=0.0.0.0 \
  -e NODE_ENV=production \
  -e DATA_DIR=/data \
  -e TZ=Asia/Kolkata \
  -v "${APP_VOLUME}:/data" \
  --memory 512m --memory-swap 512m \
  --cpus 1 \
  --pids-limit 256 \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  -p "127.0.0.1:${APP_HOST_PORT}:${APP_CONTAINER_PORT}" \
  "${APP_IMAGE}:latest"
'''
        }
      }
    }

    stage('Smoke Test') {
      when {
        anyOf {
          expression { env.BRANCH_NAME == null }
          branch 'main'
        }
      }
      steps {
        sh '''#!/bin/bash
set -euo pipefail
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${APP_HOST_PORT}/api/health" | grep -q '"ok":true'; then
    echo "Smoke test passed on port ${APP_HOST_PORT}"
    exit 0
  fi
  sleep 2
done
echo "Smoke test failed on port ${APP_HOST_PORT}"
docker logs --tail 200 "$APP_CONTAINER" || true
exit 1
'''
      }
    }
  }

  post {
    always {
      sh '''
        docker run --rm -v "$PWD":/w -w /w alpine:3.20 \
          chown -R "$(id -u):$(id -g)" /w 2>/dev/null || true
      '''
      script {
        try {
          cleanWs(deleteDirs: true, disableDeferredWipeout: true, notFailBuild: true)
        } catch (err) {
          echo "post cleanWs skipped: ${err}"
          sh 'find . -mindepth 1 -maxdepth 1 -exec rm -rf {} + || true'
        }
      }
      sh 'docker image prune -f >/dev/null 2>&1 || true'
    }
    failure {
      echo 'Pipeline failed. Check stage logs above.'
    }
    success {
      echo "Deployed ${env.GIT_SHORT_SHA} on port ${env.APP_HOST_PORT}"
    }
  }
}
