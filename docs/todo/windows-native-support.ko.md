# Coral의 Windows 네이티브 지원 조사

조사 대상은 Coral 0.10.37(285b8b96), Windows 11 Pro x64, Node.js 26.10.0, npm 11.19.1이다. Linux와 macOS에서 제공하는 기능을 Windows에서도 유지하는 것이 목표다. 일반 사용자 계정에서 WSL이나 Git Bash를 필수로 설치하지 않고 실행하는 환경을 기준으로 삼았다.

**첫 번째 검증 목표는 배포본으로 백엔드를 두 번 동시에 시작해 하나만 살아남고, 상태 조회와 종료 후 재시작까지 성공하는 것이다.** 여기에 번들 검증, 프로세스 식별, 잠금과 저장소, IPC가 모두 필요하다. 이 단계가 통과해도 provider 실행과 작업 복구는 별도로 검증해야 한다.

## 1단계 진행 상황

Windows PowerShell에서 Node.js 26으로 일반·개발·릴리스 빌드, 테스트 타입 검사, 패키지 및 릴리스 검증이 통과했다. 한글과 공백이 포함된 경로에서 core.autocrlf=true로 새로 체크아웃해 기존 배포 번들의 검증도 확인했다. [빌드 절차](../build-system.md#windows-powershell)와 Windows CI 작업을 추가했다.

## 2단계 테스트 실행과 실패 분류

[테스트 실행기](../../scripts/test.mjs)는 설치된 TypeScript와 Vitest를 Node로 직접 실행한다. 로컬에서는 두 작업을 병렬 실행하고 CI에서는 별도 단계에서 타입을 검사한다. [모의 파일 시스템](../../tools/simulation/core/memory-storage.ts)의 상위 디렉터리 탐색이 Windows에서도 루트에서 종료되며, 훅과 HUD의 첫 줄을 Vitest가 처리하도록 클라이언트 모듈은 LF로 체크아웃한다. [장기 작업 배치 테스트](../../tests/unit/runtime/durable-cli-wrapper-placement.test.ts)는 실행 실패 시 실제 Vitest 통신 채널을 끊지 않도록 격리했다.

**PowerShell에서 `npm test`는 보고서를 출력한 다음 실패 코드 1로 종료했다.** Windows CI에는 [실행기](../../tests/unit/vitest/test-runner.test.ts)와 [모의 저장소](../../tests/unit/support/memory-storage.test.ts)의 회귀 테스트 5건을 추가했다. 이 5건은 로컬에서 모두 통과했다. 전체 기본 실행 범위와 시간 기준은 유지했으며 새로 건너뛰는 테스트는 없다.

| Windows 11, Node.js 26.10.0, Vitest 4.0.18 | 실행 결과 |
|---|---|
| 단위·불변조건 파일 569개 | 통과 379, 실패 189, 건너뜀 1 |
| 수집된 테스트 4,762건 | 통과 3,330, 실패 1,413, 건너뜀 19, pending 0 |
| 별도 진단 | 수집 실패 5개 파일, 처리되지 않은 오류 14건, 시간 여유 기준 미달 4건 |

수집 실패 파일은 경로 검증 4개와 TypeScript 소스 탐색 1개다. 해당 파일의 테스트는 건수에 잡히지 않는다. 처리되지 않은 오류는 출력 경로 검증 7건, 장기 작업 실행 거부 4건, sleep 실행 실패 2건, 프로세스 식별 실패 1건이다. 이 진단과 시간 기준 미달은 아래 실패 건수에 더하지 않는다.

| 실패한 테스트의 첫 오류 기준 | 건수 |
|---|---:|
| 작업 디렉터리 정규화 599, 통신 주소 정규화 149 | 748 |
| 작업 위치 기록 74, rename EPERM 69, fsync EPERM 63, custody 디렉터리 동기화 49, DB 형식 파일 25 | 280 |
| env 명령 실행 실패 | 32 |
| 장기 작업 실행 거부 | 8 |
| 문자열 대신 null 수신 | 8 |
| 나머지 오류와 단언 실패 | 337 |

기본 실행에는 통합 및 수명주기 E2E가 포함되지 않는다. 별도로 실행한 `npm run test:capacity`는 테스트 진입에 성공했지만 유지보수 잠금 해제 후 상태 기록이 `committed` 대신 `not-published`로 돌아와 실패했다.

## 3단계 네이티브 경로와 작업 디렉터리 검증

[작업 디렉터리 검증](../../src/runtime/canonical-work-dir.ts)과 통신 주소 검증 규칙을 유지했다. 테스트에서 가상의 작업 디렉터리와 소켓 파일명을 운영체제에 맞는 절대 경로로 생성한다. [TypeScript 불변조건 검사](../../tests/helpers/ts-production-program.ts)는 컴파일러가 돌려주는 경로와 로컬 경로의 구분자를 맞춰 검사 대상을 찾는다.

[실제 런타임](../../src/runtime/real.ts)은 장기 작업의 출력·환경·실행 정보 파일 경로를 `join`으로 생성한다. [모의 실행기](../../tools/simulation/core/mock-process.ts)는 작업 디렉터리 경계를 검사할 때 해당 OS의 구분자를 사용한다. 다른 드라이브와 UNC 공유, 상위 디렉터리로 이탈하는 출력, 이름이 비슷한 옆 디렉터리를 거부하는지 검사했다. Windows CI에서 실행하는 7개 파일 58건이 로컬에서 통과했다.

| PowerShell에서 실행한 `npm test` | 2단계 | 3단계 |
|---|---:|---:|
| 수집 실패 파일 | 5 | 0 |
| 통과 | 3,330 | 4,206 |
| 실패 | 1,413 | 657 |
| 건너뜀 | 19 | 19 |
| 처리되지 않은 오류 | 14 | 7 |

2단계에서 통과한 3,330건이 모두 통과했다. 기존 실패 756건이 통과했고 수집 복구 및 회귀 검사 추가로 120건이 더 실행됐다. 경로 검증에서 멈췄던 748건 중 733건이 통과했다. 나머지 15건은 작업 위치 기록, 결과 파일 저장, 인계 정보 동기화, CLI 환경 전달에서 실패했다. 모의 출력 경로 오류 7건은 해소됐다. 전체 실행은 여전히 종료 코드 1이다.

실제 Windows 프로세스 관리, 로컬 IPC와 저장소 복구는 별도 과제다. 테스트에서 사용하는 소켓 경로가 검증을 통과해도 Windows에서 실제로 해당 주소로 연결할 수 있다는 의미는 아니다.

### 3단계 후속 작업 — PowerShell에서 작업 안내 명령 재실행

[작업 안내 명령](../../src/cli/format/jobs.ts)은 Windows에서 PowerShell 문법으로 경로와 입력을 인용한다. [셸 테스트](../../tests/unit/cli/format/jobs-send.test.ts)는 Windows에서는 Windows PowerShell, Linux와 macOS에서는 Bash로 출력된 명령을 해석하고 `coral-cli` 역할을 하는 함수가 받은 인자와 현재 디렉터리를 비교한다. 공백·한글·작은따옴표·곡선 따옴표·줄바꿈·변수 및 명령 치환 문자가 포함된 입력을 확인한다. 실제 실행 파일과 npm 래퍼의 인자 전달은 별도로 검증해야 한다.

Windows CI 대상은 로컬에서 8개 파일 143건이 통과했다. 전체 기본 테스트는 4,883건 중 4,210건 통과, 654건 실패, 19건 건너뜀으로 종료했다. 처리되지 않은 오류는 7건이다. 2단계에서 통과했던 테스트가 새로 실패한 사례는 없다.

## 4단계 첫 작업 — 파일과 디렉터리 동기화

Windows에서 같은 일반 파일과 디렉터리를 각각 `r`과 `r+`로 열어 비교했다. 이 PC에서는 읽기 전용 핸들의 `fsync`가 모두 `EPERM`으로 실패했고 읽기·쓰기 핸들에서는 성공했다. [FlushFileBuffers의 쓰기 권한 요건](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers)에 맞춰 [동기화용 열기 플래그](../../src/infra/sync-open-flags.ts)를 분리했다. 이미 열려 있는 쓰기 핸들은 그대로 사용한다. Windows에서 동기화할 경로를 다시 열 때만 `r+`를 사용하고 Linux·macOS에서는 `r`을 유지한다.

[실제 파일 시스템 테스트](../../tests/unit/runtime/durable-storage.test.ts)에서 동기·비동기 동기화, 없는 경로에서의 실패, 교체 직전 취소, 기존 파일 교체, 경쟁 발행 시 선행 파일 보존을 확인했다. 동기화 실패는 기존처럼 호출자에게 전달한다. 이 검사는 강제 전원 차단 후의 복구 시험을 포함하지 않는다.

Windows CI 대상 12개 파일 182건이 로컬에서 통과했다. 전체 기본 테스트는 4,886건 중 4,475건 통과, 392건 실패, 19건 건너뜀이다. 이전 통과 4,210건을 유지했고 기존 실패 262건이 통과했다. 선행 오류가 사라지면서 디렉터리 이동 중 `EPERM`이 관찰되는 테스트는 69건에서 74건으로 늘었다.

## 4단계 후속 작업 — 새 저장소 세대 발행

Windows에서 SQLite가 열린 파일을 포함하는 폴더는 이름 변경이 거부됐다. [새 세대 발행 잠금](../../src/store/epoch/mint-lock.ts)은 생성·준비·발행 과정에서 이동하지 않는 저장소 루트의 `.coral-epoch-publication.lock`에 공유 잠금을 유지한다. 새 주소의 `.lock`을 공유 모드로 연 뒤에만 루트 잠금을 해제한다. Linux·macOS에서는 기존처럼 폴더 안의 열린 잠금을 그대로 인계한다.

정리·보호·이전 컨트롤러 부재 확인 등 배타 잠금이 필요한 경로는 폴더 내부 잠금을 얻기 전과 후에 발행 잠금을 확인한다. Windows에서는 발행 중 같은 저장소의 다른 세대에 대한 배타 작업도 일시적으로 보류될 수 있다. 루트의 잠금 파일은 재사용한다. 파일의 존재만으로 실행 중이라고 판단하지 않는다.

[발행 테스트](../../tests/unit/store/epoch-publication.test.ts)는 단계별 경합, 동시 발행, 인계 실패와 손상된 잠금 경로를 검사한다. 별도 Node 프로세스로도 각 이동 직후와 인계 직후에 배타 잠금이 차단되고 정상 해제 또는 발행 프로세스 종료 후 획득되는 것을 확인했다. 이 실험은 중단된 세대의 파일 정리까지 검증하지 않았다. Windows CI 대상 15개 파일 229건은 로컬에서 통과했다.

최종 `npm test`는 571개 파일에서 4,890건을 수집해 4,518건 통과, 353건 실패, 19건 건너뜀으로 종료했다. 처리되지 않은 오류는 7건이다. 3단계 후속 작업에서 통과한 4,210건을 유지했고 기존 실패 301건과 추가 회귀 검사 7건이 통과했다. 중간 실행에서 한 번 실패한 custody 복구 요약 테스트는 최종 실행에서 통과했다.

남은 디렉터리 이동 `EPERM` 14건은 모두 이미 발행된 세대에서 발생했다. 보호·복원·삭제 시 기존 독자가 열고 있는 주소 및 배타 잠금과의 조율이 필요하다. 별도 `npm run test:capacity`도 유지보수 잠금 해제 후 `committed`를 기대한 자리에 `not-published`를 반환해 실패했다. 실제 백엔드 기동과 수명주기 검증에도 IPC와 프로세스 관리 작업이 남아 있다.

## 4단계 후속 작업 — 발행된 세대의 보호·복원·삭제

Windows에서는 세대를 이동하는 프로세스가 직접 연 SQLite `.lock`도 디렉터리 이름 변경을 막았다. [세대 이동 잠금](../../src/store/epoch/directory-lock.ts)은 원본과 목적지의 상위 폴더에 있는 발행 잠금을 배타적으로 잡고, 기존 세대의 `.lock`을 배타적으로 획득해 모든 독자가 닫혔는지 확인한다. 내부 핸들을 닫은 뒤에도 이동과 주소 갱신이 끝날 때까지 상위 잠금을 유지한다. 반대 방향 이동과 경합하면 상대의 상위 잠금을 기다리지 않고 보류한다. 같은 상위 폴더에 있는 다른 세대의 신규 열기도 이 동안 지연될 수 있다. Linux·macOS는 기존처럼 내부 잠금을 유지한 채 이동한다.

일반 독자와 과거 작업 조회는 세대 잠금을 얻을 때까지만 상위 잠금을 공유한다. 상위 잠금 파일이 없는 구형 저장소를 읽기 전용으로 조회할 때는 파일을 만들지 않는다. 쓰기 복구는 상위 잠금을 잡은 상태에서 내부 잠금을 열어 이동 중인 세대에 진입하지 않는다. 과거 작업 조회를 위해 잠금 파일을 만들 때 이미 이동한 세대의 옛 디렉터리를 다시 만들지 않는다.

[경합 테스트](../../tests/unit/store/epoch-directory-lock.test.ts)와 [잠금 해제 실패 테스트](../../tests/unit/store/epoch-lock-release-barrier.test.ts)에서 기존 독자 두 명, 보호와 복원, 쓰기 복구, 손상된 목적지 잠금, 내부 잠금 해제 실패를 다룬다. 별도 Node 프로세스에서도 이동 전후의 읽기 차단과 해제를 확인했다. 이름 변경 직후 자식 프로세스를 강제 종료해도 다른 프로세스가 목적지를 열 수 있었다. 이 검사는 중단된 주소 갱신의 복구 전체를 검증하지 않는다.

PowerShell에서 빌드, 테스트 타입 검사, 저장소 초기화 번들 계약 검사와 Windows CI 대상 20개 파일 258건이 통과했다. 전체 `npm test`는 572개 파일에서 4,895건을 수집해 4,543건 통과, 333건 실패, 19건 건너뜀으로 종료했다. 처리되지 않은 오류는 7건이다. 이전에 통과한 4,518건을 모두 유지했고, 기존 실패 20건과 추가 검사 5건이 통과했다. 이전에 디렉터리 이동 `EPERM`으로 실패한 14건이 모두 해결됐다.

별도 `npm run test:capacity`는 유지보수 잠금 해제 후에도 `committed` 대신 `not-published`를 반환해 실패했다. 이 인계 경로와 프로세스 종료 후의 세대 보유 기록 정리, 구버전 저장소 호환성 검증이 남아 있다.

## 4단계 후속 작업 — 인계 상태 발행과 Windows 프로세스 식별

유지보수 잠금을 해제한 뒤 인계 상태 발행이 보류된 원인은 쓰기 프로세스 식별 실패였다. 격리한 복제본에서 `writerIdentity`가 `legacy_source_writer_observation_unknown`을 반환하는 것을 확인했다. 이 PC에는 기존 Windows 조회에 사용하던 `wmic`가 없었다.

[프로세스 식별](../../src/infra/node-process.ts)은 Windows PowerShell의 절대 경로로 프로필 없이 .NET의 `Process.StartTime.ToFileTimeUtc()`를 호출한다. 동기·비동기 모두 2초 제한을 유지하고, 결과는 반올림 없이 문자열로 비교한다. 자기 프로세스의 성공한 관찰만 재사용한다. 시각을 얻을 수 없으면 식별 불가로 처리한다. 이 값만으로 프로세스 종료를 허용하지 않는다. 기존 실험용 WMIC 토큰과 새 토큰의 혼용은 검증하지 않았다.

[단위 테스트](../../tests/unit/infra/windows-process-incarnation.test.ts)는 PID 재사용, 비정상 응답, 비동기 조회 자식의 종료 추적 등을 다룬다. 별도 Node 부모와 자식이 서로를 조회한 실험에서도 동기·비동기 결과가 일치했고 자식 종료 후에는 식별값이 나오지 않았다. 외부 PID를 조회할 때마다 PowerShell을 시작하므로 반복 조회 비용이 남는다.

Windows CI에 추가한 [인계 통합 테스트](../../tests/integration/coordinator/handoff-routing/status.integration.test.ts) 2건과 단위·불변조건 검사 21개 파일 263건이 로컬에서 통과했다. 유지보수 잠금을 보유하거나 쓰기 프로세스를 식별할 수 없으면 상태 DB가 생기지 않는다. 잠금 해제 후 쓰기 권한을 얻으면 발행이 완료된다. 전체 검사에서는 이전 실패 12건이 통과했으나 복구 중 손상 기록을 보고하는 검사가 실행마다 1~2건 실패했다.

## 4단계 후속 작업 — 복구 중 손상 기록 보존

[작업 소유권 기록 복구](../../src/coordinator/services/recovery/custody-reconciliation.ts)에서 읽을 수 없는 항목의 절대 경로와 정상 항목의 UUID를 함께 정렬했다. Windows에서 숫자로 시작하는 UUID는 드라이브 문자보다 먼저 올 수 있다. 정상 항목에서 처리 한도에 도달하면 이미 읽은 손상 기록도 보고하지 못했다. 다음 순회 전에 파일이 복원되면 최초 손상 증거가 사라졌다.

읽을 수 없는 항목을 먼저 기록한 다음 정상 항목에 처리 한도를 적용한다. 정상 항목의 순서와 재개 위치는 유지한다. [회귀 테스트](../../tests/unit/coordinator/services/recovery/custody-reconciliation.test.ts)에서 숫자로 시작하는 UUID로 조건을 고정해 수정 전 누락과 수정 후 보고를 확인했다. 처리 한도가 0인 경우, 도중에 복구된 파일, 보고에 따른 추가 읽기 여부를 포함한 15건이 통과했다.

최종 Windows CI 대상 22개 파일 278건이 로컬에서 통과했다. 전체 `npm test`는 572개 파일에서 4,898건을 수집해 4,558건 통과, 321건 실패, 19건 건너뜀으로 종료했다. 처리되지 않은 오류는 6건이다. 세대 이동 수정 직후와 비교하면 WMIC 모의 검사 2건을 새 검사 5건으로 교체했고, 나머지 기존 통과 4,541건을 유지했으며 기존 실패 12건이 통과했다.

## 5단계 — 실제 supervisor 기동과 로컬 IPC

PowerShell에서 격리된 홈을 지정하고 `npm run build`로 만든 `node clients/build/coral-cli backend start`를 실행했다. supervisor가 기동해 자식을 만든 뒤, 자식은 [실행 수명 잠금](../../src/infra/launch-admission-record.ts)을 열 때 SQLite 오류 14로 종료했다. 실행 주체와 빌드 정보를 인코딩한 실제 잠금 경로는 312~315자였다. 이 PC의 별도 SQLite 실험에서 일반 경로는 281자에서 열리지 않았고 Windows 확장 경로는 811자에서도 같은 파일을 열었다. [파일 잠금](../../src/infra/fs-lock.ts)이 SQLite에 전달하는 경로만 `toNamespacedPath`로 변환해 실행 정보를 보존했다.

이후 자식은 IPC 바인딩까지 도달했다. 기동 실패 후에는 supervisor가 정리를 위해 배타적으로 열었던 `lifetime.lock`이 폴더 이동을 막았다. Windows에서는 자식이 실행 기록을 발행하는 동안 실행 디렉터리의 `launch-lifetimes.v1.lock`을 공유한다. 정리 시에는 이 잠금을 배타적으로 잡고 기존 자식의 부재, 내부 잠금 해제 여부와 파일 식별값을 확인한다. 상위 잠금을 유지한 채 내부 핸들을 닫고 이동한다. 같은 홈으로 재시작해 이전 실행에서 남은 3건을 회수하고 재시도 후에도 정리 대기 기록이 없는 것을 확인했다. Windows에서는 환경변수 크기를 산정할 때 기존 기본 예산을 사용하며 `getconf`를 실행하지 않는다.

[IPC 서버](../../src/transport/ipc/server.ts)는 명시적으로 전달된 로컬 Windows 파이프 주소에 파일 시스템의 디렉터리 생성·잔여 소켓 삭제 절차를 적용하지 않는다. 이미 사용 중인 이름이면 기존 리스너에 양보한다. [Windows 통합 테스트](../../tests/integration/transport/ipc/windows-pipe.test.ts) 3건에서 동시 바인딩, 데이터 왕복, 정상 종료와 강제 종료 뒤 재바인딩, 게시된 파일 이름만으로 파이프 소유권을 주장하는 요청 거부를 확인했다.

이 시점의 기본 주소는 여전히 `coordinator.sock`이라 실제 진단은 `listen EACCES`, CLI 종료 코드는 69였다. 인계받은 자식의 종료 권한도 미구현이다. `inherited-startup`과 `precommit-recovery`에서 `SIGTERM` 전달을 기대한 6건이 실패한다.

Windows CI에 지정한 단위·불변조건 검사 24개 파일 294건, 인계 통합 검사 2건, 파이프 통합 검사 3건이 로컬에서 통과했다. 전체 `npm test`는 572개 파일에서 4,901건을 수집해 4,567건 통과, 315건 실패, 19건 건너뜀으로 종료했다. 처리되지 않은 오류는 6건이다. 4단계에서 통과한 4,558건을 유지했고 기존 실패 6건과 추가 검사 3건이 통과했다.

### 5단계 후속 작업 — PowerShell에서 백엔드 동시 기동과 재기동

**소스에서 빌드한 백엔드가 Windows에서 기동한다.** PowerShell에서 다음 명령으로 재현할 수 있다. [기동 검사](../../scripts/check-windows-backend.mjs)는 한글과 공백을 포함한 임시 홈을 만들고 현재 사용자의 Coral 홈과 분리한다. 배포본 `clients/bridge`는 바꾸지 않았다.

```powershell
npm run build
node scripts/check-windows-backend.mjs
```

1. 두 CLI가 동시에 `backend start`를 실행한다. 양쪽이 성공하고 같은 supervisor PID, coordinator PID, 인스턴스 ID와 파이프를 관찰하는지 확인한다. 이미 기동한 뒤 같은 명령을 한 번 더 실행해 재사용을 검증한다.
2. `backend status`에서 `Backend ok`, 실행 중인 커널, recovery와 kb의 online 상태를 확인한다. `backend shutdown` 뒤 실행 정보가 사라지고 두 프로세스가 실제로 종료될 때까지 기다린다.
3. 홈과 저장소를 유지하고 다시 시작한다. 새 인스턴스가 같은 파이프를 사용하고 정상 상태로 돌아오는지 확인한 후 종료한다.

Windows의 [기본 주소와 호환 주소](../../src/infra/path/coordinator.ts)는 사용자 SID, 실행 디렉터리와 빌드 종류로 결정한다. [파이프 바인딩](../../src/infra/windows-coordinator-pipe.ts) 직후 공개 전에 소유자를 확인하고 네트워크 로그온을 거부하며 현재 사용자만 허용하는 DACL을 적용한다. SID 조회에는 `whoami.exe`, 접근 제어에는 Windows PowerShell과 .NET을 사용한다.

첫 기동 뒤 재시작하면 기존 저장소 전환 기록이 POSIX 모드 검사에서 `record_mode`로 거부됐다. [Windows 파일 접근 검사](../../src/infra/windows-private-access.ts)는 실제 소유자와 접근 규칙을 확인한다. 일반 읽기는 권한이 열린 기록을 거부한다. 저장소 조정 중에는 기존 잠금 아래에서 소유자가 일치하는 일반 파일의 권한을 복구할 수 있다. 인증 정보를 쓰기 전에 실행 디렉터리에도 소유자 전용 상속 규칙을 적용한다.

로컬에서 Windows CI 대상 27개 파일 344건, 인계 통합 검사 2건, 파이프 통합 검사 5건이 통과했다. 전체 `npm test`는 572개 파일 4,901건 중 4,590건 통과, 292건 실패, 19건 건너뜀, 처리되지 않은 오류 6건이다. 직전 단계보다 23건 더 통과했다.

### 5단계 후속 작업 — supervisor 장애와 인계받은 자식의 종료

격리한 홈의 `plugin/bridge`에 현재 빌드 결과를 복사해 실행했다. 수정 전에는 supervisor를 강제 종료하자 coordinator도 즉시 종료하고 실행 정보가 남았다. Windows에서 [coordinator 생성](../../src/coordinator-launch/child-process.ts)에 `detached`와 `windowsHide`를 적용하고 부모와의 IPC는 유지했다. 기동 승인, 실행 잠금과 감시 절차는 기존 경로를 따른다.

기존 coordinator가 살아남자 같은 빌드로 감시 관계를 복구하는 도중 Node가 named pipe 리스너를 자식에게 전송할 때 `handle.setSimultaneousAccepts is not a function` 오류를 냈다. 재시도 중 종료 요청과 충돌해도 업그레이드 기록이 남았다. Windows에서는 [대체 supervisor](../../src/coordinator-launch/inherited-children.ts)가 실행 소유권과 자식의 정상 상태를 확인한 뒤 인계 정보를 보낸다. [기존 coordinator](../../src/runtime/supervisor-loss.ts)가 challenge, 실행 ID, 빌드 세트, PID, 생성 시각과 현재 실행 정보를 대조한다. 일치하면 기존 리스너를 유지하고 대체 supervisor와 양방향 감시를 계속한다. 원래 부모와의 연결이 끊어지면 해당 부모의 감시 타이머를 정리한다.

인계받은 자식의 종료는 [전용 로컬 파이프](../../src/infra/windows-coordinator-retirement.ts)로 정상 종료를 요청한다. 실행별 파이프에 쓰기가 성공한 뒤 단조 시계 기준 유예 시간을 적용한다. 강제 종료 전에는 실행 소유권과 승인 상태를 재검사하고 Windows 프로세스 핸들을 연 상태에서 FILETIME을 대조한다. 불일치나 관찰 실패 시 PID만으로 강제 종료하지 않는다.

```powershell
npm run build
node scripts/check-windows-backend.mjs --supervisor-loss
```

이 검사는 임시 플러그인의 supervisor 경로와 생성 시각을 검증한 후 그 프로세스만 강제 종료한다. 원래 coordinator의 생존과 대체 supervisor의 정상 상태 관찰, CLI 상태 응답, 종료, 불필요한 업그레이드 기록 부재, 같은 홈 재기동을 검증한다. Windows CI 대상 단위 검사 30개 파일 356건, 파이프 통합 검사 7건, 인계 통합 검사 2건이 로컬에서 통과했다. 강제 종료 검사에서는 생성 시각이 100ns 다른 대상의 생존과 정확히 일치한 시험용 프로세스의 종료를 확인했다.

### 5단계 후속 작업 — 서로 다른 빌드 사이의 실시간 인계

Windows에서 기존 방식으로 named pipe 리스너를 자식에게 보내면 Node가 `handle.setSimultaneousAccepts is not a function` 오류를 냈다. 이제 Windows에서는 중계 프로세스 하나가 기본 파이프와 호환용 파이프를 계속 열어 둔다. 각 coordinator는 주소마다 `127.0.0.1`에 임시 포트를 하나 열고, 중계 프로세스와 상호 인증한 연결만 받아들인다. 공개 주소와 부팅 토큰은 전환 전후에 유지된다. 마지막 coordinator가 제어 연결을 닫으면 중계 프로세스도 종료한다.

새 coordinator는 저장소에 서비스 권한을 기록한 후 모든 주소의 목적지를 한 번에 바꾼다. 이전 coordinator에 남아 있던 연결과 수신 중인 프레임은 기존 자식 IPC로 넘긴다. Linux와 macOS에서는 기존 리스너 전달 방식을 유지한다.

```powershell
npm run build
npm exec -- vitest run --config vitest/integration.ts tests/integration/transport/ipc/windows-pipe.test.ts
npm exec -- vitest run --config vitest/integration.ts tests/integration/coordinator/windows-succession.test.ts
```

Windows CI 대상 31개 파일 363건, 파이프 검사 9건, 빌드 전환 검사 1건, 기존 인계 검사 2건이 로컬에서 통과했다. 기본 주소와 호환 주소의 동시 전환과 원복, 인증 실패 거부, 프레임을 두 번에 나눠 보낸 요청의 응답을 확인했다. 동시 기동과 재기동, supervisor 교체 검사도 다시 통과했다.

별도 실험에서는 같은 소스를 버전만 달리해 빌드한 0.10.37과 0.10.38을 임시 플러그인 경로에 설치했다. PowerShell에서 전환 중 최초 주소와 토큰으로 보낸 상태 요청 222건에 이전 PID가 207건, 새 PID가 15건 응답했다. 새 빌드의 CLI 상태 조회와 종료도 성공했다.

이 결과는 양쪽 빌드가 모두 중계 프로토콜을 지원하는 경우에 해당한다.

### 5단계 후속 작업 — 중계 프로세스 장애와 업그레이드 실패

정상 서비스 중 중계 프로세스만 종료되면 coordinator가 기존 포트와 주소를 사용해 중계를 다시 시작한다. 이미 끊긴 클라이언트 연결은 다시 연결해야 한다. 중계를 교체하는 동안에는 새 요청도 실패할 수 있다. 인계 결과가 확정되기 전에는 양쪽이 동시에 중계를 띄우지 않도록 자동 교체를 중단한다.

```powershell
node scripts/check-windows-backend.mjs --relay-loss
npm exec -- vitest run --config vitest/integration.ts tests/integration/coordinator/windows-succession.test.ts
```

첫 검사는 임시 플러그인의 경로와 부모 PID, 생성 시각을 확인한 중계 프로세스만 강제 종료한다. coordinator와 supervisor의 PID, 인스턴스 ID, 파이프 주소가 유지되는지, 새 중계가 요청에 응답하고 정상 종료 시 함께 사라지는지 확인한다.

두 번째 검사는 정상 전환과 두 가지 오류를 비교한다. 새 빌드가 저장소를 열지 못하면 이전 coordinator가 쓰기 권한을 회수할 때까지 기본 주소와 호환 주소에서 연결을 보관한다. 미완성 프레임은 연결 수와 버퍼 용량 제한에 포함한다. 전환에 성공해야 보관한 소켓을 자식에게 넘기므로 실패한 자식에서 소켓을 돌려받을 때 일부 바이트가 누락되는 문제를 피한다. 반대로 새 빌드의 서비스 권한이 확정된 후 이전 빌드의 종료 절차에서 오류가 나면 새 빌드가 계속 서비스한다.

Windows PowerShell에서 최종 빌드로 세 전환 시나리오를 두 차례 연속 통과했다. 650ms 간격으로 나눠 보낸 상태 요청에 두 빌드 중 하나가 모두 응답했고, 원복 시에는 기존 PID와 인스턴스 ID가 유지됐다. Windows CI 대상 34개 파일 378건, 파이프 검사 9건, 기존 인계 검사 2건과 중계 및 supervisor 교체 검사도 통과했다.

개발 중 다른 검사를 동시에 실행한 실험에서 인계와 쓰기 권한 복구가 모두 기존 제한 시간을 넘긴 사례가 있었다. 최종 전환 검사는 CI 순서대로 따로 실행했다. 부하가 높은 환경의 복구, 인계 도중 중계 프로세스가 함께 종료되는 경우, 장기 실행 중인 provider 작업의 인계, supervisor 무응답, 파이프 생성부터 DACL 적용까지의 경쟁, 릴리스 번들과 실제 플러그인 진입점 검증이 남아 있다.

### 5단계 리뷰 후속 작업 — 인계 기한과 정상 종료, 저장소 잠금

기존 검사에서 첫 프레임의 두 조각을 3.2초 간격으로 보내자 정상 업그레이드 중 여섯 요청이 응답 없이 닫혔다. 첫 프레임 수신 기한은 5초지만 이전 coordinator가 마지막 전송을 500ms만 기다린 뒤 종료할 수 있었다. 이제 보관한 프레임은 접속 당시 정해진 기한까지만 기다리고, 그 뒤 마지막 전송에 500ms를 배정한다. 같은 검사에서 누락 없이 응답했다. 전환 실패를 처리할 때도 새 빌드가 서비스 권한을 얻었는지 확인한 뒤에만 연결 전달을 중단한다. 종료 시 인증 중인 로컬 TCP 연결은 즉시 닫는다.

Windows에서 supervisor가 직접 띄운 coordinator도 전용 파이프로 정상 종료를 먼저 요청한다. 파이프를 끝내 열지 못한 자식은 별도 유예 시간이 지난 후 소유한 프로세스 핸들로 종료한다. 대체 supervisor의 생존 확인은 실제 확인 요청에만 수행하고, 응답이 끊기면 확인 주기를 늘려 반복적인 PowerShell 실행과 동일한 상태 기록을 줄인다.

pre-compact 훅은 Windows 저장소 세대를 여는 동안 상위 디렉터리 잠금을 확인한다. 기존 저장소에 잠금 파일이 없으면 생성하지 않고 세대 잠금을 얻은 직후 다시 확인한다. 정리 작업은 삭제 대상의 이름을 바꾼 직후 상위 잠금을 해제하므로 비동기 삭제 중에도 다른 세대를 읽을 수 있다.

처음 대기 목록을 비운 뒤 이전 포트에서 인증이 끝나는 연결도 첫 프레임을 끝까지 받는다. 마지막 인계 시점에 이미 접수한 연결은 기존 인증 기한 안에서 기다린 뒤 전달할 프레임을 다시 확인한다. 이 순서를 단위 검사로 재현하고, 정상 전환 검사에서 650ms와 3.2초 간격의 분할 요청을 섞어 보낸다.

Windows PowerShell과 Node.js 26.10.0에서 리뷰 반영 후 Windows CI 대상 35개 파일 385건, 파이프 검사 11건, 전환 검사 3건, 기존 인계 검사 2건이 통과했다. 전환 검사에서는 정상 전환과 두 실패 경로 모두 분할 요청에 빠짐없이 응답했다.

### 5단계 후속 작업 — 중계 경로 전환 확인

새 coordinator가 서비스 권한을 저장한 뒤 중계 프로세스가 포트를 바꾸기까지 시차가 있다. 호환 주소로 요청을 보내고 이전 포트가 인증을 시작하기 직전에 멈추는 검사에서, 이전 coordinator가 경로 전환 전에 인계 대기를 끝내는 문제를 재현했다.

이제 중계 프로세스는 기본 주소와 호환 주소를 한 번에 전환하고, 이전 포트로 보낸 연결에서 서버 인증 응답을 받거나 연결이 닫힐 때까지 기다린다. 서버는 해당 연결을 인증 대기 목록에 등록한 뒤에만 응답한다. 중계가 기존 제어 파이프로 전환 완료를 알리면 이전 coordinator는 남은 인증과 첫 프레임을 확인하고 마지막 전송을 마친다.

공개 파이프 주소는 그대로 유지된다. 이전 연결을 기다리는 동안에도 새 coordinator가 같은 주소로 들어오는 새 요청에 응답한다. 원복 후 다시 전환할 때는 소유권을 얻은 횟수만큼 완료 신호를 확인한다.

구버전 중계에서 물려받은 티켓에 완료 신호 지원 표시가 없으면 기존 방식으로 인증 대기 목록만 확인한다. 새 중계의 완료 신호가 5초 안에 오지 않으면 경고를 남기고, 제어 연결이 닫히면 즉시 남은 인증 확인으로 넘어간다. 이런 경우 이전 포트에 늦게 도착한 요청은 재접속이 필요할 수 있다.

Windows PowerShell에서 파이프 검사 12건과 빌드 전환 검사 3건이 통과했다. 파이프 검사는 인증을 지연한 채 경로를 바꾸는 경우, 원복 후 재전환, 완료 신호 시간 초과, 구버전 형식의 티켓을 포함한다.

### 5단계 후속 작업 — 대체 supervisor의 IPC 단절 복구

기존 supervisor를 잃은 coordinator가 대체 supervisor를 띄운 뒤, 둘 사이의 IPC만 끊기면 대체 supervisor가 잠금을 계속 보유해 다음 감시자를 띄울 수 없었다. Windows에서는 IPC가 끊긴 대체 supervisor가 새 인계 요청을 중단하고 기존 coordinator의 상태, PID와 생성 시각, 실행 기록과 감시 권한을 다시 확인한다. 다른 자식을 기동하거나 감시하는 중이 아니고 기존 coordinator만 정상 서비스 중임을 확인하면 잠금을 반납하고 정상 종료한다. coordinator는 종료를 관측한 뒤 잠금을 확인하고 새 supervisor를 띄운다.

`node scripts/check-windows-backend.mjs --supervisor-loss`는 임시 플러그인에서 원래 supervisor를 종료한 뒤 첫 대체 supervisor의 IPC만 끊는다. 수정 전에는 15초 동안 해당 프로세스가 종료되지 않았다. 수정 후에는 종료 코드 0과 다음 supervisor의 감시 기록을 확인했다. coordinator PID와 인스턴스 ID, 공개 파이프 주소가 유지됐고 같은 빌드로의 업그레이드 요청도 생기지 않았다.

PID가 재사용됐거나 점유 상태가 불명확하면 잠금 반납을 보류한다. 인계 중인 자식이 남아 있는 경우에도 기존 supervisor가 감시를 계속한다.

### 5단계 후속 작업 — IPC 연결을 유지한 채 멈춘 대체 supervisor

같은 빌드의 기존 coordinator를 인수한 대체 supervisor가 응답하지 않으면 다음 순서로 복구한다.

1. 마지막 유효 응답 후 10분이 지나면 새 확인 요청을 보내고 30초를 기다린다. 유효한 응답이 오면 교체를 취소한다.
2. supervisor의 생성 시각과 coordinator의 실행 기록을 대조한다. 기존 coordinator만 실행 중이고 인계 요청이나 진행 중인 업그레이드가 없을 때 IPC를 닫는다. supervisor가 직접 잠금을 반납하고 종료할 수 있도록 30초를 더 기다린다.
3. 여전히 종료되지 않으면 같은 조건을 다시 확인하고 coordinator가 기동할 때 얻은 자식 프로세스 핸들로 종료한다. 실제 종료를 관측하고 잠금을 확인한 뒤에만 다음 supervisor를 띄운다.

인계 요청을 보낸 시점부터 자식의 종료 또는 기동 거부를 확인할 때까지는 PID나 실행 기록이 아직 없어도 교체를 보류한다. coordinator가 직접 끊지 않은 IPC 연결의 단절만으로는 강제 종료하지 않는다. 절전 등으로 coordinator의 감시 주기가 크게 지연된 경우에도 깨어난 직후 곧바로 강제 종료하지 않는다.

가상 시계 검사는 Windows CI에 포함했다. 실제 10분의 무응답과 두 번의 유예 시간을 확인하는 장시간 검사는 빌드 후 PowerShell에서 별도로 실행한다.

```powershell
node scripts/check-windows-backend.mjs --supervisor-hang
```

Windows PowerShell에서 두 차례 실험했다. 대체 supervisor의 이벤트 루프를 멈춘 뒤 첫 빌드에서 662초, 최종 빌드에서 663초 후 해당 프로세스가 종료됐다. 두 경우 모두 새 supervisor가 같은 coordinator를 이어받았고 PID와 인스턴스 ID, 공개 파이프 주소가 유지됐다. 최종 빌드는 무응답 632초 시점에도 상태 요청에 응답했다.

### 6단계 — 실행 중인 Codex 작업과 provider 호스트 인계

Windows PowerShell과 Node 26에서 실제 supervisor, coordinator 두 빌드, guardian, reaper, proxy와 CLI를 실행했다. Codex 자리는 [기존의 로컬 app-server](../../tests/fixtures/transfer-codex-appserver.cjs)를 호출하는 테스트용 `codex.exe`로 대체했다. 이 테스트는 Windows의 .NET Framework C# 컴파일러를 사용한다. 외부 모델이나 실제 계정은 사용하지 않는다.

- [사전 검사와 실행](../../src/infra/windows-shell.ts)은 전달받은 PATH의 절대 경로에서 실행 파일을 찾는다. 사용자의 작업 폴더를 암묵적으로 먼저 검색하지 않는다. npm 설치 지원 범위는 아래 7단계에 기록했다.
- guardian, reaper, proxy는 각자 사용자 SID, 실행 디렉터리, 역할과 인스턴스로 구분한 [이름 있는 파이프](../../src/infra/windows-coordinator-pipe.ts)를 쓴다. 제어 정보와 인계 비밀을 쓰기 전에 실행 디렉터리의 ACL을 설정하고, 캡슐을 읽을 때 소유자와 접근 권한을 다시 확인한다.
- guardian은 provider 작업을 허용하기 전에 [Windows Job Object](../../src/infra/windows-provider-job.ts)에 proxy를 넣는다. Windows PowerShell의 Add-Type으로 Win32 API를 호출한다. 프로세스 핸들에서 생성 시각까지 대조하고 guardian과 reaper가 각각 상속 불가 핸들 하나를 보유한다. coordinator 교체에는 영향을 받지 않는다. 둘 다 사라지면 [마지막 핸들이 닫힐 때 종료하는 설정](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_basic_limit_information)이 후손까지 회수한다. 정상 회수 시에는 Job의 활성 프로세스 수와 기록된 프로세스들의 부재를 확인한다.
- [인계 검사](../../tests/integration/coordinator/provider-host-transfer-process.test.ts)는 이전 coordinator의 종료, 두 의무의 인수, 제어 빌드 변경과 호스트 빌드 유지, 관리 프로세스 세 개와 테스트 서버의 PID 및 생성 시각 유지를 확인한다. 기존 `jobs wait --verbose`에서 전환 전후 메시지를 받고 첫 실행의 결과 파일과 완료 상태를 확인한다. Windows에서는 테스트 강제 정리 전에 백엔드를 종료하고 해당 프로세스들이 사라질 때까지 기다린다.
- [후손 회수 검사](../../tests/integration/provider-proxy/windows-job.test.ts)는 생성 시각 불일치와 중복 연결을 거부하는지, guardian만 사라져도 proxy가 유지되는지 확인한다. proxy가 먼저 사라진 뒤 남은 후손의 명시적 회수와 두 관리 프로세스 손실에 따른 자동 회수를 따로 검증한다.

빌드 후 Windows CI와 같은 순서로 아래 검사를 실행한다.

```powershell
npm exec -- vitest run --config vitest/integration.ts tests/integration/provider-proxy/windows-job.test.ts
npm exec -- vitest run --config vitest/integration.ts tests/integration/coordinator/provider-host-transfer-process.test.ts
```

### 7단계 — 실제 Codex 실행, 취소와 대화 재개

PowerShell에서 Node 26.10.0과 Codex CLI 0.177.3을 사용했다. 설치된 네이티브 `codex.exe`와 임시 폴더에 npm으로 설치한 같은 버전의 `@openai/codex`를 각각 확인했다. npm 실험에서는 네이티브 설치 디렉터리를 PATH에서 제외했다. 두 실험 모두 기존 로그인 프로필을 사용했으며 Coral 데이터와 작업 폴더는 임시 디렉터리로 분리했다.

1. 빈 작업 폴더에서 `coral-cli codex -i`로 짧은 문자열을 요청하고 첫 실행의 완료를 확인했다.
2. 같은 작업 ID로 `jobs send`를 실행했다. `Turn started`를 확인한 뒤 `jobs abort`로 중단했고 `jobs wait`에서 `Turn interrupted`와 `aborted`를 확인했다.
3. 같은 작업에 `jobs send`로 첫 답변을 다시 요청했다. 세 실행의 스레드 ID가 같았고 첫 번째와 세 번째 결과 파일에 같은 답변이 있었다. `jobs detail`에 세 실행이 `completed`, `aborted`, `completed` 순서로 남았다.

실행 파일을 찾을 때 각 PATH 디렉터리에서 `codex.exe`를 먼저 확인한다. `codex.cmd`가 있으면 npm 전역 설치 디렉터리 또는 프로젝트의 `node_modules/.bin`에 대응하는 `@openai/codex/bin/codex.js`를 찾아 Coral을 실행한 Node로 호출한다. 사전 검사와 app-server에 같은 규칙을 적용한다. 임의의 배치 파일이나 PowerShell 스크립트는 실행하지 않는다.

Windows CI는 [로컬 서버를 사용한 취소·재개 검사](../../tests/integration/coordinator/provider-host-transfer-process.test.ts)에서 한글, 공백, `&`가 있는 npm 전역 설치 경로와 실행 시 실패하는 배치 파일을 사용한다. 실제 계정과 네트워크가 필요 없다. 테스트 서버는 선택한 프로필에 대화 기록 파일을 남기며 재개 요청의 스레드 ID를 기록한다. 실제 npm 패키지로 모델을 호출한 실험은 프로젝트 로컬 설치에서 수행했다.

### 8단계 — 공유 Codex 호스트에서 한 작업만 취소

PowerShell에서 네이티브 Codex CLI 0.177.3과 기존 로그인 프로필로 모델을 호출했다. 같은 임시 작업 폴더에서 두 작업을 시작했다. 두 번째 턴이 시작된 뒤 첫 작업에만 `jobs abort`를 보냈다. 취소 전후에 proxy와 wrapper의 PID, `codex.exe app-server`의 PID와 생성 시각이 같았다. 두 작업의 스레드 ID와 턴 ID는 달랐다. 첫 작업은 `aborted`로 끝났고 두 번째 작업은 실행을 계속했다. 두 번째 작업의 첫 실행 결과 파일에 요청한 1부터 140까지의 수와 마지막 확인 문자열이 순서대로 모두 있었다.

[공유 호스트 인계 검사](../../tests/integration/coordinator/provider-host-transfer-process.test.ts)는 로컬 Codex 테스트 서버와 실제 Coral 프로세스를 사용한다. 두 작업이 같은 서버에서 진행되는 동안 빌드를 교체하고, 기존 coordinator의 종료를 확인한 뒤 새 coordinator에서 첫 작업만 취소한다. [테스트 서버](../../tests/fixtures/transfer-codex-appserver.cjs)는 스레드와 턴이 모두 일치하는 중단 요청만 받는다. 두 번째 작업에만 새 진행 메시지를 보내고 완료를 허용한다. 교체 전부터 대기하던 CLI의 출력과 결과 파일, 시작된 턴 수, 서버와 관리 프로세스의 PID 및 생성 시각을 대조한다. 이 검사는 6단계의 Windows CI 명령에 포함된다.

### 9단계 — PTY가 없는 배포본에서 Claude print 실행, 취소와 재개

PowerShell에서 Claude Code 2.1.351의 네이티브 실행 파일과 기존 로그인 프로필을 사용했다. 임시 디렉터리에 복사한 플러그인의 `coral-claude-appserver.cjs`에서 `@lydell/node-pty`를 찾을 수 없는 상태로 `CORAL_CLAUDE_TRANSPORT=print`를 지정했다. 첫 실행과 후속 요청이 완료됐다. 두 번째 실행이 이미 끝난 뒤 도착한 취소 요청은 완료 기록을 바꾸지 않았다.

세 번째 실행에서 `claude.exe -p`가 `--resume`으로 실행 중일 때 `jobs abort`를 보냈다. 해당 실행은 `aborted: signal_abort`로 기록됐고 자식 프로세스가 종료됐다. 같은 작업에 `jobs send`로 첫 답변을 다시 요청하면서 답변 내용은 제공하지 않았다. 첫 번째와 네 번째 실행의 `result.md`에 모두 `CORALPRINTOK`가 기록됐다.

[Windows 통합 테스트](../../tests/integration/coordinator/provider-host-transfer-process.test.ts)는 실제 Coral 번들과 [로컬 Claude 테스트 프로그램](../../tests/fixtures/transfer-claude-print.cjs)을 사용한다. 별도 로그인이나 모델 호출 없이 세션 생성, 입력 수신 후 중단 요청 전달, 자식 종료, 동일한 세션 ID로 재개, 결과 파일과 호스트 종료를 확인한다. Windows CI에 Claude CLI 탐지, 앱 서버 인자와 PTY 로딩 오류, print 프로토콜과 컨트롤러 단위 테스트도 포함했다.

TUI는 [설치 환경에 따라](../configuration.md#L430) PTY가 별도로 필요하다. 번들 구성은 유지했다.

### 9단계 후속 작업 — 인계 기록 교체 중 권한 검사

공유 Codex 호스트 인계 테스트에서 새 coordinator의 기록을 기다리던 중 권한 검사가 한 번 실패했다. 별도 실험에서 같은 사용자만 접근 가능한 두 파일을 준비하고 [Windows 권한 검사](../../src/infra/windows-private-access.ts) 도중 첫 파일을 두 번째 파일로 교체했다. 두 파일은 각각 검사를 통과했지만 파일 ID가 달라진 검사에서는 접근을 거부했다. 교체가 끝난 뒤 다시 검사하자 통과했다.

통합 테스트는 검사 전후에 파일이 사라졌거나 교체된 경우에만 해당 관측을 버린다. 다음 시도에서 새 파일의 권한과 내용을 처음부터 확인한다. 같은 파일에 대한 검사 실패는 그대로 보고한다. 배포 코드의 권한 검증은 변경하지 않았다.

### 10단계 — Claude print 응답 생성 중 coordinator 교체

PowerShell에서 PTY가 없는 플러그인 두 개와 실제 Claude Code 2.1.351을 사용했다. 같은 소스에서 만든 번들에 서로 다른 버전과 빌드 ID를 부여해 호환되는 두 빌드를 준비했다. 첫 빌드에서 Claude에 1부터 1400까지의 수와 마지막 확인 문자열을 요청하고 `jobs wait --verbose`를 시작했다. `claude.exe -p`가 실행 중일 때 두 번째 빌드의 coordinator를 기동했다.

이전 coordinator의 종료를 확인한 뒤에도 `claude.exe`의 PID와 생성 시각, 부모 PID가 교체 전과 같았다. 인계 완료 기록에서 새 coordinator가 `provider-operations`와 `provider-proxy-sets`를 모두 인수했음을 확인했다. 기존 대기 CLI는 종료 코드 0으로 끝났고 실행 기록에는 완료된 첫 실행 하나만 있었다. 해당 실행의 `result.md`에는 숫자 1400개가 순서대로 모두 있었고 마지막 값은 `CORALTRANSFEROK`였다.

[Windows 통합 테스트](../../tests/integration/coordinator/provider-host-transfer-process.test.ts)는 [로컬 Claude 테스트 프로그램](../../tests/fixtures/transfer-claude-print.cjs)이 첫 진행 메시지를 보낸 뒤 추가 입력을 기다리게 한다. 두 빌드 사이의 인계와 기존 coordinator의 종료를 확인하고 새 빌드의 `jobs send`로 실행 중인 턴에 메시지를 보낸다. 기존 대기 CLI의 읽음 알림, 결과 파일의 세션 ID·프로세스 ID·추가 입력, 실행 횟수와 종료 후 프로세스 상태를 검증한다.

### 11단계 — Claude 작업 인계 도중 새 coordinator 강제 종료

[Windows 인계 테스트](../../tests/integration/coordinator/provider-host-transfer-process.test.ts)에서 실제 Coral 프로세스와 로컬 Claude print 테스트 프로그램을 사용했다. [테스트용 백엔드](../../tests/fixtures/succession-interposition.ts)는 지정한 시점에 처음 도달한 프로세스만 자신의 PID를 파일에 기록하고 `SIGKILL`로 종료한다. 재시도와 복구 프로세스는 같은 파일을 다시 만들 수 없어 장애가 반복되지 않는다. 배포 번들에는 이 동작이 들어가지 않는다.

| 강제 종료 시점 | PowerShell에서 관측한 복구 과정 |
| --- | --- |
| 새 coordinator가 저장소를 연 뒤 서비스 시작을 기록하기 직전 | 기존 coordinator가 쓰기 권한을 회수하고 인계를 보류했다. 자동 재시도에서 다른 시도 ID와 PID로 인계를 마쳤다. |
| 서비스 시작과 접속 정보를 기록한 뒤 기존 coordinator에 확인을 보내기 직전 | 종료된 PID의 완료 기록이 잠시 남았다. 복구 프로세스가 기존 인계 기록을 이어받고 완료 기록의 PID와 제어 세대를 갱신했다. |

테스트는 종료된 PID를 제외하고 인계 완료 기록의 PID, 인스턴스 ID, 빌드 ID를 현재 coordinator와 대조한다. 두 경우 모두 기존 대기 CLI와 provider 호스트가 유지됐다. 복구 후 `jobs send`로 보낸 메시지를 같은 Claude 자식 프로세스가 읽었고 기존 세션의 첫 실행에서 결과를 반환했다. 두 번째 실행은 만들어지지 않았다.

실패 진단 중 [supervisor 기록 조회](../../tests/support/supervisor-evidence.ts)가 Windows에서 존재하지 않는 `/proc/locks`를 열어 원래 오류를 가리던 문제도 수정했다. Linux에서만 해당 잠금 표를 조회한다. Windows에서는 시작 기록과 인계 상태를 표시하고 잠금 보유자는 미확인으로 남긴다.

### 12단계 — Claude 작업 인계 도중 기존 coordinator 강제 종료

[Windows 인계 테스트](../../tests/integration/coordinator/provider-host-transfer-process.test.ts)에 기존 coordinator가 종료되는 두 경우를 추가했다. PowerShell에서 실제 Coral 프로세스와 로컬 Claude print 테스트 프로그램으로 확인했다.

| 기존 coordinator의 강제 종료 시점 | 관측 결과 |
| --- | --- |
| 새 coordinator가 저장소를 열고 서비스 시작 기록을 쓰기 직전 | 기존 프로세스가 사라진 뒤 첫 번째 새 coordinator가 같은 시도 ID로 인계를 완료했다. |
| 새 coordinator의 서비스 시작을 확인하고 기존 coordinator가 권한을 반납하는 단계 | 기존 coordinator의 정상 종료 절차가 중단돼도 새 coordinator가 계속 요청을 처리했다. |

첫 번째 검사에서는 [테스트용 백엔드](../../tests/fixtures/succession-interposition.ts)가 첫 시도에서만 새 coordinator를 멈추고 PID를 파일에 기록한다. 인계 상태가 `attempting`이고 해당 PID가 인계 대상이며 완료 기록이 없는지 확인한다. 기존 coordinator의 PID와 생성 시각을 대조한 뒤 강제 종료하고 종료를 확인한 다음 새 coordinator를 진행시킨다. 최종 접속 정보의 PID가 멈춰 뒀던 프로세스와 같아야 통과한다. 두 번째 검사는 `incumbent-release`에 진입한 기존 coordinator가 스스로 강제 종료하도록 했다.

두 경우 모두 인계 전부터 대기한 CLI가 복구 후의 읽음 알림과 완료 결과를 받았다. 같은 Claude 자식 프로세스와 세션이 `jobs send`로 보낸 추가 입력을 처리했고 실행 기록은 한 건이었다. 별도 실험에서 기존 coordinator가 종료된 뒤 첫 번째 새 coordinator도 기한 내에 서비스를 시작하지 못하자 이전 빌드가 다시 기동했다. 새 시도 ID로 인계를 마친 뒤에도 같은 작업을 완료했다. 이 기한 만료 실험은 자동 검사 두 건에 포함되지 않는다.

### 13단계 — proxy 없이 로컬 provider 호스트 실행

Windows에서는 로컬 래퍼가 자신을 전용 Job Object에 넣고 유일한 비상속 핸들을 보유한다. 등록 성공 후에만 provider를 실행한다. coordinator는 배치 확인 메시지와 custody 기록의 PID·생성 시각이 일치해야 호스트를 받아들인다. proxy를 사용하는 경우 기존 guardian과 reaper의 공동 소유를 유지한다.

[Windows 통합 테스트](../../tests/integration/provider-proxy/windows-wrapper.test.ts)는 로컬 서버와 초기화 요청을 주고받는다. 생성 시각이 다른 종료 요청이 거부되고 coordinator가 기록된 호스트를 회수하면 별도 실행한 후손까지 사라지는 것을 확인한다.

### 14단계 — Windows durable CLI 실행과 회수

부모는 실행 정보와 환경변수를 쓰기 전에 작업 디렉터리의 ACL을 현재 사용자 전용으로 설정한다. 기존 실행 기록 게시 절차를 거친 래퍼가 Node 실행기를 먼저 띄운다. 실행기는 IPC로 명령을 받기 전까지 대기한다. 래퍼가 실행기의 PID와 생성 시각을 확인하고 전용 Job Object에 배치한 뒤에만 명령과 환경변수, 입력을 보낸다. 짧은 명령이 프로세스 조회보다 빨리 종료돼도 복구 기록에는 실행기 식별자가 남는다.

래퍼가 Job Object의 유일한 비상속 핸들을 소유하므로 실행을 요청한 부모가 사라져도 작업이 계속된다. 명령 종료 시 래퍼는 남은 후손을 회수하고 Job Object가 비었음을 확인한 뒤 종료 코드를 보고한다. 복구 중 취소 시에는 같은 Windows 프로세스 핸들에서 생성 시각을 확인하고 래퍼를 종료한다. 별도 자식 PID에 종료 신호를 보내지 않는다.

[통합 테스트](../../tests/integration/provider-proxy/windows-wrapper.test.ts)에서 입력·인자·환경변수, 표준 출력과 오류, 0이 아닌 종료 코드, 분리한 후손 정리, 복구 경로의 취소, 부모 종료 후 작업 지속을 확인한다. [런타임 단위 테스트](../../tests/unit/runtime/runtime.test.ts)는 Windows에서 결과 파일의 ACL을 검사한다.

### 15단계 — 플러그인 번들에서 호스트 배치 검증

[호스트 배치 통합 테스트](../../tests/integration/coordinator/provider-host-placement.test.ts)를 Windows CI에 추가했다. 실제 CLI와 backend 번들, npm 형태로 설치한 로컬 Codex 테스트 서버를 사용한다. Windows에서는 CIM으로 서버와 래퍼의 부모 PID를 추적해 coordinator와 proxy 중 누가 호스트를 소유하는지 확인한다.

각각 다른 계정으로 proxy 슬롯을 모두 점유하면 다음 계정의 작업은 로컬 호스트에서 실행되고 완료 후 호스트가 종료된다. 유휴 proxy가 슬롯을 반환하면 다음 호스트는 proxy에서 실행된다. 같은 계정의 서로 다른 작업 디렉터리는 proxy 하나를 공유하면서 별도 서버와 작업 경로를 유지한다.

### 16단계 — proxy 기동 실패 후 로컬 실행과 슬롯 회수

[실패 주입용 스크립트](../../tests/fixtures/fail-first-proxy.cjs)를 임시 플러그인의 coordinator 환경에서만 로드한다. 첫 proxy가 제어 채널을 열기 전에 종료 코드 86으로 끝나도록 했다. 수정 전에는 첫 작업이 로컬에서 완료돼도 guardian이 정리 결과를 보고하기 전에 코드 0으로 종료돼 coordinator가 유일한 슬롯을 계속 보류했다.

[guardian](../../src/provider-proxy/role-main.ts)은 기동 실패 시 정리와 재시도를 끝낼 때까지 이벤트 루프를 유지한다. Windows에서는 reaper와 Job Object 등록 전의 proxy를 원래 자식 핸들로 정리한다. 등록 후 실패하면 해당 Job Object를 보존해 후손까지 회수한다. 관측할 수 없는 동안에는 정리를 보류한다. 종료 코드 74는 기존의 기동 실패 정리 완료 신호다.

[번들 통합 테스트](../../tests/integration/coordinator/provider-host-placement.test.ts)는 첫 guardian의 종료 코드, 세 역할의 종료, 로컬 호스트의 소유자와 종료, 다음 작업의 proxy 소유자 및 두 작업의 완료를 확인한다. 실제 모델 호출 없이 로컬 Codex 테스트 서버로 검증했다. Linux cgroup 전용 장애 주입 두 건은 Windows에서 실행하지 않는다.

### 17단계 — 작업 도중 로컬 호스트 강제 종료와 같은 경로에서의 재실행

[호스트 배치 테스트](../../tests/integration/coordinator/provider-host-placement.test.ts)에서 한 계정이 proxy 슬롯을 점유한 채 다른 계정의 로컬 래퍼를 종료했다. Job Object가 서버를 회수하고 작업이 `provider_exit`로 확정된 직후에도 호스트 종료 확인은 진행 중일 수 있다. 이때 같은 계정과 작업 디렉터리로 다시 실행하면 기존에는 `provider_host_draining`으로 실패했다.

[호스트 관리자](../../src/coordinator/live/provider-hosts/index.ts)는 예기치 않은 종료에도 기존 유휴 호스트 정리와 같은 방식으로 최대 30초 동안 해당 슬롯의 종료 확인을 기다린다. 이 변경은 모든 운영체제에 적용된다. 정리가 실패하거나 보류된 경우 슬롯을 열지 않는다. [단위 테스트](../../tests/unit/coordinator/live/provider-hosts/idle-acquisition.test.ts)에서 동시 요청의 대체 호스트 공유, 대기 시간 제한, 취소, 종료 및 정리 실패를 검증한다. Windows 번들 테스트에서 대체 작업과 먼저 실행 중이던 proxy 작업이 모두 완료됐다.

### 18단계 — 공유 proxy에서 한 서버의 장애 격리

같은 계정으로 서로 다른 작업 디렉터리에서 두 서버를 실행하고, 동일한 proxy가 두 서버를 소유하는지 확인한다. Windows에서는 proxy가 관리하는 서버들이 같은 Job Object에 속하므로 대상 서버 하나만 강제 종료한다. [통합 테스트](../../tests/integration/coordinator/provider-host-placement.test.ts)는 서버와 래퍼가 모두 종료되고 해당 작업이 `job.provider_failed` 이벤트를 근거로 실패했는지 검사한다.

동일한 작업 디렉터리에서 다시 실행한 서버가 기존 proxy에 배치되고 proxy의 PID와 생성 시각이 그대로 유지되는지 확인한다. 다른 작업은 대체 작업이 완료될 때까지 실행 중인 상태를 유지하고 이후 정상적으로 완료된다. Windows의 이 검증은 Linux의 호스트별 cgroup 전체 종료 시험과 장애 주입 범위가 다르다.

### 19단계 — 실제 Claude 작업 인계 후 추가 입력과 완료

Windows의 PowerShell 7.7.1과 Node 26.10.0에서 PTY가 없는 두 플러그인과 Claude Code 2.1.351의 print 모드로 두 번 확인했다. [통합 테스트](../../tests/integration/coordinator/provider-host-transfer-process.test.ts)는 임시 프로젝트에 무작위 값을 담은 파일을 만든다. Claude가 이 파일을 읽기 직전에 [PreToolUse 훅](../../tests/fixtures/live-claude-read-gate.cjs)이 최대 90초 동안 대기한다. 훅이 보고한 세션 ID로 실행 중인 `claude.exe`를 식별한다.

새 coordinator가 `provider-operations`와 `provider-proxy-sets`를 인수하고 기존 coordinator가 종료된 뒤 두 번째 값을 생성했다. 새 빌드의 `jobs send`로 이 값을 전달한 직후에도 Claude의 PID와 생성 시각이 같았다. 파일 읽기를 허용하자 기존 `jobs wait --verbose`가 읽음 알림을 받고 종료 코드 0으로 끝났다. 첫 실행의 `result.md`에 두 값이 요청한 순서와 형식으로 정확히 들어 있었고 두 번째 실행은 없었다. 작업 완료 후 Claude가 종료됐으며 백엔드 종료 후 guardian, reaper, proxy도 모두 종료됐다.

이 검사는 실제 모델 사용량이 발생하므로 기본 실행과 CI에서는 건너뛴다. 별도로 로그인한 테스트용 Claude 설정 디렉터리, PATH의 `claude.exe`, Git for Windows, 빌드된 Coral 번들이 필요하다. 설정 경로에 세션 기록이 남을 수 있다. 아래 예시에서 경로는 준비한 테스트 프로필의 절대 경로로 바꾼다.

```powershell
$env:CORAL_TEST_LIVE_CLAUDE_CONFIG = 'C:\coral-test\claude-profile'
$env:CORAL_TEST_LIVE_CLAUDE = '1'
try {
    npm exec -- vitest run --config vitest/integration.ts tests/integration/coordinator/provider-host-transfer-process.test.ts -t "steers a live Claude Code"
} finally {
    Remove-Item Env:CORAL_TEST_LIVE_CLAUDE, Env:CORAL_TEST_LIVE_CLAUDE_CONFIG
}
```

### 20단계 — 별도 설치한 Windows PTY의 종료 처리

Windows x64에서 `@lydell/node-pty@1.2.0-beta.12`와 해당 플랫폼 바이너리를 별도 경로에 설치했다. 플러그인의 번들 구성과 기본 전송 방식인 print는 그대로다. [테스트 쓰기 보호 코드](../../vitest/coral-write-guard.cjs)가 경로 검사 중 `lstat`으로 ConPTY의 단일 클라이언트 파이프를 먼저 열어 실제 연결이 `EBUSY`로 실패했다. Windows 로컬 파이프는 파일 시스템의 심볼릭 링크 검사에서 제외했다.

Windows PTY는 신호를 넘기는 종료 요청을 거부하므로 인자 없이 한 번만 `kill()`을 호출한다. 자식이 스스로 종료한 뒤에는 이미 반환된 PID로 콘솔을 조회하지 않도록 `kill()`을 호출하지 않는다. 이 단계에서는 종료 통지를 받으면 내부 `_agent`로 입력 파이프와 출력 워커를 정리했다. 22단계에서 이 내부 API 의존을 제거했다.

검사는 자연 종료와 종료 요청을 한 부모 프로세스에서 연이어 실행한다. 각각 Node의 `PipeWrap`과 `MessagePort` 수가 원래 값으로 돌아오고 부모 프로세스가 스스로 종료되는지 확인한다. 별도 실험에서 수정한 종료 처리를 적용한 채 한 부모에서 `node --version`을 PTY로 다섯 번 실행했다. 자식이 스스로 종료한 뒤마다 가비지 수집을 실행했지만 부모의 Windows 전체 핸들 수는 193, 196, 199, 202, 205로 증가했다. 이 수치는 실제 Claude 세션에서 측정한 값과 구분해야 한다.

### 21단계 — 실제 Claude TUI 입력, 취소, 백엔드 종료 후 재개

Windows x64, PowerShell 7.7.1, Node 26.10.0, Claude Code 2.1.351에서 아래 검사를 통과했다. 첫 실행과 세 번째 실행은 완료됐고 두 번째 실행은 `signal_abort`로 종료됐다. 종료 응답 직후 임시 저장소를 지울 때 `EPERM`이 발생한 사례가 있어 테스트는 coordinator와 provider 호스트가 종료된 것을 확인한 뒤 정리한다.

[실제 계정 검사](../../tests/integration/coordinator/provider-host-transfer-process.test.ts)는 테스트 플러그인에 PTY 패키지 두 개를 복사하고 `CORAL_CLAUDE_TRANSPORT=tui`를 지정한다. 첫 요청에서 임의의 코드를 전달한다. 두 번째 실행은 파일 읽기 직전에 멈추고 `jobs abort`로 취소한다. 백엔드와 기존 Claude 프로세스가 종료된 후 같은 작업에 `jobs send`로 세 번째 실행을 요청한다. Claude의 `--resume` 인자가 파일 읽기 훅에서 받은 세션 ID와 같은지, 첫 코드를 다시 알려 주지 않아도 결과 파일에 정확히 반환하는지 확인한다. 이 검사는 실행 도중의 추가 입력을 지원하는 print 경로와 구별된다.

실제 모델 사용량이 발생한다. 아래 예시의 경로는 테스트 전용으로 준비한다. Claude Code에서 로그인과 첫 실행 설정을 마친 프로필, 해당 프로필에서 신뢰한 빈 작업 폴더, Git for Windows 및 빌드된 번들이 필요하다. 테스트는 신뢰 설정을 변경하지 않는다. 테스트 프로필과 별도 설치한 패키지는 실행 후에도 지정한 경로에 남는다.

```powershell
$env:CORAL_TEST_LIVE_CLAUDE_CONFIG = 'C:\coral-test\claude-profile'
$env:CORAL_TEST_LIVE_CLAUDE_WORK = 'C:\coral-test\work'
$env:CORAL_TEST_LIVE_CLAUDE_PTY = 'C:\coral-test\pty'
try {
    npm install --prefix $env:CORAL_TEST_LIVE_CLAUDE_PTY --no-save --no-package-lock '@lydell/node-pty@1.2.0-beta.12'
    if ($LASTEXITCODE -ne 0) { throw 'PTY installation failed' }
    $env:CORAL_TEST_LIVE_CLAUDE_TUI = '1'
    npm exec -- vitest run --config vitest/integration.ts tests/integration/coordinator/provider-host-transfer-process.test.ts -t "interrupts and resumes live Claude Code"
} finally {
    Remove-Item Env:CORAL_TEST_LIVE_CLAUDE_TUI, Env:CORAL_TEST_LIVE_CLAUDE_CONFIG, Env:CORAL_TEST_LIVE_CLAUDE_WORK, Env:CORAL_TEST_LIVE_CLAUDE_PTY -ErrorAction SilentlyContinue
}
```

### 22단계 — Claude TUI 자연 종료 후 Windows 핸들 누적 해결

설치한 `@lydell/node-pty-win32-x64@1.2.0-beta.12`의 `conpty.node`와 원본 `node-pty@1.2.0-beta.12`의 같은 바이너리는 SHA-256이 일치했다. 원본 패키지의 `src/win/conpty.cc`에서 `SetupExitCallback`은 자식의 프로세스 핸들을 닫지만 가상 콘솔을 닫지 않는다. `ClosePseudoConsole`을 호출하는 `PtyKill`은 등록된 PTY ID가 필요하다. 자연 종료 통지를 받은 뒤 네이티브 종료 함수를 호출해도 핸들 증가가 그대로 재현됐다. 종료 전에 명시적으로 중단하면 수가 일정했다.

[Windows PTY 처리](../../src/providers/claude/appserver/windows-pty.ts)는 대화형 Claude 한 프로세스마다 동일한 앱 서버 번들로 전용 Node 프로세스를 하나 시작한다. 이 프로세스는 기존 Windows Job Object에 속하며 PTY를 직접 연다. 입력과 출력은 IPC로 전달한다. 종료 코드 전송이 끝나면 전용 프로세스가 종료되어 Windows가 남은 핸들을 회수한다. 브로커는 전용 프로세스의 종료를 확인한 뒤 컨트롤러에 알린다. 이 방식은 활성 PTY당 Node 프로세스 하나의 메모리와 시작 시간이 추가된다. print와 다른 운영체제의 실행 경로, PTY 별도 설치 정책은 유지했다.

Windows x64, Node 26.10.0에서 같은 부모가 PTY를 반복 실행한 뒤 부모의 `HandleCount`를 측정했다. 자연 종료에는 `node --version`을 사용했고 중단 검사에는 첫 출력 후 대기하는 Node 자식을 사용했다. 비교 기준은 각 실행 안에서의 증가량이다.

| 실행 조건 | 순서대로 측정한 부모 핸들 수 |
| --- | --- |
| 기존 처리, 자연 종료 | 193, 196, 199, 202 |
| 기존 처리, 자연 종료 통지 후 네이티브 종료 함수 호출 | 193, 196, 199, 202 |
| 기존 처리, 실행 중 중단 요청 | 190, 190, 190, 190 |
| 전용 프로세스 사용, 최종 번들에서 자연 종료 | 179, 179, 179, 179, 179, 179 |

[회귀 검사](../../tests/fixtures/windows-claude-pty.mjs)는 실제 PTY에서 실행 파일 탐색 실패, 비정상 종료 코드 전달, 입력과 출력, 반복 중단 요청을 검사한다. 예열 후 자연 종료와 중단을 섞어 Node 리소스와 Windows 핸들 수를 비교한다. 별도 실험에서는 부모를 먼저 종료한 뒤 전용 프로세스와 PTY 자식의 종료를 확인했다. 실제 Claude Code로 21단계의 취소 및 재개 검사도 통과했다.

### 23단계 — PowerShell에서 플러그인 훅 실행

[Claude](../../clients/hooks/claude.json) 26개, [Codex](../../clients/hooks/codex.json) 20개, [Copilot](../../clients/hooks/copilot.json) 16개 명령에서 POSIX `test -d`와 셸 변수 치환을 제거했다. Node가 호스트의 환경 변수에서 플러그인 루트를 읽고 그 안의 스크립트를 실행한다. 설치 경로가 사라졌으면 조용히 끝난다.

[명령 검사](../../tests/unit/hooks/manifest-commands.test.ts)는 세 설정의 모든 항목에서 대상 파일과 인자를 검사한다. 각 호스트의 대표 명령은 PowerShell 7.7.1과 Windows PowerShell 5.1에서 한글, 공백, 따옴표, 달러 기호가 있는 경로로 실행했다. 실제 Claude Code 2.1.351도 임시 플러그인의 `SessionStart`를 호출했다. 이 확인에서는 모델 호출을 차단했다. 실제 Codex와 Copilot에서 세션 전체를 검증하는 작업은 남아 있다.

### 24단계 — 종료 시 미확인 작업 검사

[Stop 훅](../../clients/hooks/session-job-guard.mjs)은 활성 플러그인의 확장자 없는 `bridge/coral-cli`를 현재 Node 실행 파일로 시작하고 운영체제의 PATH 구분자를 사용한다. Windows에서 세션 상태는 사용자 임시 디렉터리에 기록한다. PowerShell에서 Codex 설정의 실제 명령과 테스트용 CLI를 연결해 소유자와 조회 인자, 활성 플러그인의 우선순위, 같은 실행에 대해 최초 한 번만 종료를 차단하는 동작을 확인했다.

### 25단계 — 세션 시작 시 프로젝트 제외 설정 갱신

[프로젝트 설정 갱신 프로세스](../../clients/hooks/project-ignore-owner.mjs)는 Windows에서 검증한 잠금 파일에 SQLite 배타 트랜잭션을 열고 같은 프로세스에서 갱신을 수행한다. 기존 시간 제한과 Git 문맥 재검사를 유지한다. 다른 프로세스가 소유 중이면 종료 코드 75, 잠금 파일이 심볼릭 링크면 69를 반환한다. 기존 POSIX 경로는 계속 `flock`을 사용한다.

Windows에서 디렉터리 동기화는 4단계와 같이 쓰기 권한이 있는 핸들을 사용한다. 동일한 디렉터리에서 `O_RDONLY`는 `fsync`가 `EPERM`으로 실패하고 `O_RDWR`는 성공했다. 새 저장소에서 `.git/info/exclude`와 `.claude/coral`이 첫 실행에 모두 `synced`로 기록됐다. 두 PowerShell 버전에서 실제 Claude 설정의 `SessionStart` 명령과 훅 파일을 임시 플러그인에 넣고 응답, 제외 규칙, 디렉터리 심볼릭 링크를 확인했다. 이 검사는 링크 생성 권한이 있는 환경에서 실행했다.

### 26단계 — Windows에서 Bash 도구 사용 및 훅 전체 회귀 검사

[Bash 명령 재작성](../../clients/hooks/bash-rewrite.mjs)은 Git Bash에서 드라이브 문자의 콜론이 PATH를 나누지 않도록 MSYS 경로를 사용한다. 실제 Git Bash에서 `command -v coral-cli`가 활성 플러그인을 가리키고, 백그라운드 명령의 시작과 종료 코드 17이 Node 훅과 같은 디렉터리에 기록되는 것을 확인했다. 이 경로는 호스트에서 Bash 도구를 사용할 때만 적용된다.

[Windows CI](../../.github/workflows/ci.yml)에 아래 검사를 추가했다. 로컬에서 19개 파일 중 473건이 통과했고 `flock`이 설치돼야 실행되는 기존 검사 1건은 건너뛰었다. `equip`의 Linux 마운트 모의 검사는 Windows 경로로도 동작한다. 실제 Windows의 `.exe` 탐색과 시스템 드라이브 판정도 같은 파일에서 검사한다. 실행 파일 설치 검증은 남아 있다.

```powershell
npm exec -- vitest run --config vitest/default.ts tests/unit/hooks/ --maxWorkers=4
```

### 27단계 — PowerShell 도구의 명령 실행과 권한 판단

[훅 진입점](../../clients/hooks/bash-rewrite.mjs)은 Claude와 Copilot의 `PowerShell` 입력을 구분한다. Windows의 Codex는 `Bash`로 표시한 기본 셸 호출도 PowerShell로 처리한다. [PowerShell 명령 처리](../../clients/hooks/lib/powershell-rewrite.mjs)는 활성 플러그인의 CLI를 현재 Node로 직접 실행한다. 기존 `CORAL_OWNER`가 없을 때만 세션 ID를 넣고 `jobs wait` 호출을 종료 검사에 기록한다.

자동 승인은 인자를 리터럴로 재구성할 수 있는 단일 `coral-cli` 명령에 한정한다. 복합 명령은 Windows PowerShell 구문 분석기로 명령 위치를 확인하고 권한 판단을 호스트에 맡긴다. 분석기가 이해하지 못하는 PowerShell 7 문법은 CLI 경로를 치환하지 못할 수 있다. Codex는 승인 없이 입력을 바꿀 수 없어 복합 명령을 그대로 둔다. 기존 Bash 파서는 PowerShell 명령을 승인하지 않는다.

Claude Code 2.1.351에 임시 플러그인을 로드하고 로컬 모의 모델이 PowerShell 도구로 `coral-cli jobs list --mine`을 요청하게 했다. 테스트용 CLI가 전달받은 소유자와 인자를 기록하고 다음 모델 요청에 실행 결과가 포함되는 것을 확인했다. Codex와 Copilot의 도구 호출은 30단계에서 확인했다.

이 PC에서 Microsoft Store판 PowerShell 7.7.1은 실제 `USERPROFILE`을 유지하면 정상 동작했다. 테스트용 임시 디렉터리로 `USERPROFILE`만 바꾸면 Claude의 `pwsh` 시작 단계에서 `EPERM`이 재현됐다. Coral 없이 `Write-Output`을 실행해도 같은 결과였다. 실제 `USERPROFILE`을 유지하고 `HOME`, `TEMP`, `TMP`, `TMPDIR`, `CLAUDE_CONFIG_DIR`을 임시 경로로 바꾼 경우에는 Coral 훅과 테스트 CLI가 정상 동작했다. 같은 버전의 ZIP 배포판은 임시 `USERPROFILE`에서도 성공했다. 재현 검사는 세션별 환경 변수만 변경했고 사용자 PATH와 설치 상태는 유지했다.

### 28단계 — CMD와 PowerShell 공통 CLI 실행기

[빌드](../../scripts/build-server.mjs)는 Windows와 Linux에서 모두 `coral-cli.cmd`를 생성한다. 일반 빌드에서는 `clients/build`에 있고 릴리스 빌드에서 `clients/bridge`로 복사된다. Node가 PATH에 있으면 아래처럼 실행할 수 있다. 실행기 폴더도 PATH에 있으면 두 셸에서 모두 `coral-cli --version`을 사용할 수 있다.

```cmd
clients\build\coral-cli.cmd --help
```

[번들 검사](../../scripts/verify-store-reset-build-contract.mjs)는 Windows에서 CMD, Windows PowerShell 5.1, PowerShell 7에 실제 명령을 전달해 같은 빌드의 CLI가 실행되는지 확인한다. 별도 테스트용 CLI로 공백과 한글, 따옴표로 감싼 `a & b`를 전달했고 세 셸 모두 종료 코드 17을 돌려줬다. CMD 지원 범위는 CLI 실행이다. CMD 고유의 변수 확장, 명령 재작성과 자동 승인 규칙은 구현하지 않았다.

### 29단계 — PowerShell 백그라운드 작업 추적

[작업 레지스트리](../../clients/hooks/lib/live-work-registry.mjs)는 실행 중인 PowerShell이 독점 소유한 파일 핸들을 확인한다. 셸이 강제 종료되면 Windows가 핸들을 닫으므로 다음 검사에서 즉시 종료를 판정한다. 별도 감시 프로세스가 필요하지 않다. [실행 검사](../../tests/unit/hooks/powershell-rewrite.test.ts)는 두 PowerShell 버전에서 정상 종료, 예외, 네이티브 프로그램 실패, 명시적 종료 및 종료 코드 계산식을 확인한다. 실행 중인 PowerShell 7을 강제 종료한 뒤 종료 기록 없이 잠금이 회수되는 경우도 검증했다.

Windows 로컬에서 훅 테스트 20개 파일의 481건이 통과했고 기존 `flock` 검사 1건은 건너뛰었다. `npm run build`, `npm run verify:store-reset-build`, `npm run typecheck:tests`와 변경한 TypeScript 파일의 ESLint 검사도 통과했다.

### 30단계 — 실제 Codex와 Copilot의 PowerShell 호출 및 종료 검사

실제 Codex CLI 0.177.3과 GitHub Copilot CLI 1.0.128을 임시 프로젝트에서 실행했다. Codex는 로컬 마켓플레이스를 통해 플러그인을 설치하고 임시 `CODEX_HOME`에서 검사 대상 훅을 신뢰하도록 설정했다. Copilot은 `--plugin-dir`로 플러그인을 불러왔다. 두 플러그인 모두 검사 대상인 `PreToolUse`와 `Stop` 명령만 등록했다. 모델 응답은 루프백 서버에서 제공하고 작업 목록과 대기 결과는 테스트용 CLI가 반환했다. 이 검사는 실제 모델이나 Coral 백엔드를 호출하지 않는다.

| 호스트 | 모델이 호출한 도구 | 훅의 `tool_name` | 확인한 동작 |
|---|---|---|---|
| Codex | `exec_command` | `Bash` | PowerShell 명령 재작성, 소유자 전달, 대기 후 종료 |
| Copilot | `powershell` | `Bash` | 동기·비동기 실행, 소유자 전달, 대기 후 종료 |

수정 전 Copilot은 PowerShell에서 Bash용 `export PATH`를 실행하다 실패했다. [명령 처리](../../clients/hooks/bash-rewrite.mjs)는 Windows에서 Copilot의 `Bash` 입력을 PowerShell로 보내고 `mode: "async"`를 백그라운드 작업으로 기록한다. Claude의 실제 Git Bash 호출은 기존 경로를 유지한다. Copilot 비동기 실행에서 시작 기록과 종료 코드 0을 확인했다.

두 호스트 모두 첫 종료 요청을 차단한 뒤 모델에 `coral-cli jobs wait demo`를 안내했다. 같은 세션 ID로 대기 결과를 받은 뒤 다음 종료 검사에서 미확인 작업이 없어 정상 종료됐다. Copilot은 플러그인 폴더에서 훅을, 프로젝트 폴더에서 명령을 실행했다. [세 호스트의 설정 파일을 사용하는 회귀 검사](../../tests/unit/hooks/manifest-commands.test.ts)는 이 차이와 중복 종료 차단 방지, 대기 시각 기록을 확인한다. Windows에서 훅 테스트 485건이 통과했고 기존 `flock` 검사 1건은 건너뛰었다.

#### Codex 읽기 전용 샌드박스의 PowerShell 실행 제약

실제 `USERPROFILE`을 유지한 이 PC의 Codex에서 `windows.sandbox = "unelevated"`와 읽기 전용 모드를 사용했다. Store판 PowerShell 7.7.1은 WindowsApps의 실행 별칭 두 경로와 패키지 내부의 실제 실행 파일 모두 `CreateProcessAsUserW` 오류 5로 시작에 실패했다. Coral 명령을 포함하지 않은 `Write-Output fixture`도 프로필 로딩을 끈 상태에서 실패했다. 27단계의 Claude 테스트와는 재현 조건이 다르다.

같은 샌드박스에서 Windows PowerShell 5.1과 공식 ZIP판 PowerShell 7.7.1로는 성공했다. 이 문제가 발생하면 Store판을 유지한 채 ZIP판을 별도 폴더에 풀고 Codex를 실행하는 터미널에서만 아래와 같이 경로를 지정할 수 있다. 예시 경로는 실제 압축 해제 위치로 바꾼다.

```powershell
$previousPath = $env:Path
try {
    $env:Path = "C:\Tools\PowerShell-7.7.1;$previousPath"
    codex
} finally {
    $env:Path = $previousPath
}
```

### 31단계 — 빌드한 Windows CLI에서 실제 Codex 응답 확인

PowerShell 7.7.1에서 `952018eb`를 `npm run build`로 빌드했다. Codex에 플러그인을 설치하지 않고 기존 로그인 프로필과 Codex CLI 0.177.3을 사용했다. Coral 상태와 작업 폴더는 임시 디렉터리로 분리했다.

1. 빌드한 `clients\build\coral-cli.cmd codex -i hi`로 첫 실행을 시작했다.
2. 같은 실행기의 `jobs wait <작업 ID> --embed`가 `completed`와 종료 코드 0을 반환했다. 응답은 “Hi! What would you like to work on?”이었고 `result.md` 내용과 일치했다.
3. `backend shutdown` 후 coordinator와 테스트용 guardian, reaper, proxy가 종료된 것을 확인했다.

이 검사는 실제 모델 호출과 결과 회수까지 확인한다. 플러그인 설치 후의 훅 실행이나 Codex 내부 도구의 셸 실행은 별도 검증 대상이다.

## 변경 전 재현 결과 (285b8b96)

원본 작업 트리와 사용자 상태를 보호하기 위해 임시 복제본을 사용했다. CLI 실험은 USERPROFILE, HOME, CODEX_HOME, CLAUDE_CONFIG_DIR을 임시 경로로 분리했다.

| 실험 | 결과 | 해석 |
|---|---|---|
| `npm ci`, `npm run typecheck:tests` | 성공 | 의존성 설치와 타입 검사는 이 환경에서 가능하다. |
| `npm run build` | `spawnSync npx.cmd EINVAL` | [check-simulation.mjs](../../scripts/check-simulation.mjs#L5)에서 실패했다. 복제본에서 이 호출만 Node로 로컬 tsc를 직접 실행하도록 바꾼 뒤 build-server를 다시 실행하자 번들 생성과 Kiwi WASM 검증까지 통과했다. |
| `npm test` | `spawn sh ENOENT` | [테스트 진입점](../../scripts/test.mjs#L30)이 sh를 요구한다. Vitest를 직접 실행한 결과는 아래에 별도로 기록했다. |
| `npm run verify:store-reset-build` | npm pack 검증 실패 | [검증 스크립트](../../scripts/verify-store-reset-build-contract.mjs#L111)가 npm.cmd를 직접 spawn한다. |
| `node clients/bridge/coral-cli.cjs --help` | 도움말 출력, getconf 오류가 stderr에 섞임 | [환경 크기 계산](../../src/infra/env-sanitize.ts#L32)이 POSIX 명령을 실행한다. 확장자 없는 coral-cli를 Node의 spawnSync에 직접 넘기면 ENOENT였다. |
| `node clients/bridge/coral-cli.cjs backend start` | 종료 코드 69, backend_unreachable | 기본 체크아웃에서 adjacent-bundle-mismatch와 상태 기록 중 fsync EPERM이 발생했다. 번들을 Git 원본 바이트로 복원하고 새 홈에서 재시도하면 해시 오류는 사라졌고 프로세스 식별 실패와 종료 코드 69가 남았다. |

다음 결과는 실패 지점을 분리하기 위한 표본이다. 전체 테스트의 성공률로 해석할 수 없다. [Windows 셸 테스트](../../tests/unit/infra/windows-shell.test.ts#L18)는 현재 실행 거부를 성공으로 간주하고, [프로세스 식별 테스트](../../tests/unit/infra/windows-process-incarnation.test.ts)는 WMIC 출력을 모의한다.

| Vitest 직접 실행 | 통과/전체 | 실패 관찰 |
|---|---:|---|
| unit/infra/private-socket-directory | 5/16 | POSIX 모드와 소유자 판정 |
| unit/infra/windows-process-incarnation, windows-shell | 5/5 | 현재의 거부 및 모의 동작 확인 |
| unit/runtime/runtime | 5/9 | 장기 작업 실행 거부, 경로 기대값 등 |
| unit/transport/canonical-work-dir | 11/12 | 고정된 /repo 입력이 Windows 정규 경로 검증에서 탈락 |
| integration/store/open-or-reset | 0/8 | 형식 파일 발행 실패 7건, 디렉터리 이동 실패 1건 |
| integration/store/epoch-holder-publication-interposition | 0/2 | 잠금이 열린 디렉터리 이동 실패 |
| integration/store/reset-incident-filesystem | 5/5 | 이 표본에서는 모두 통과 |

같은 표본을 복제본에서 다시 실행하려면 의존성을 설치하고 아래 PowerShell 명령을 사용한다.

~~~powershell
$unit = @(
  'tests/unit/infra/private-socket-directory.test.ts'
  'tests/unit/infra/windows-process-incarnation.test.ts'
  'tests/unit/infra/windows-shell.test.ts'
  'tests/unit/runtime/runtime.test.ts'
  'tests/unit/transport/canonical-work-dir.test.ts'
)
node node_modules/vitest/vitest.mjs run --config vitest/default.ts @unit
npm.cmd run test:store-reset:integration
~~~

## 1. 배포 바이트와 개발 도구

- **체크아웃 직후부터 무결성을 보존한다.** [현재 속성](../../.gitattributes)은 diff 표시를 제어한다. core.autocrlf=true에서 backend 번들의 SHA-256 앞 10자리가 원본 21268ea249에서 1e43710597로 바뀌었다. [번들 검증](../../src/infra/handoff-target.ts#L201)이 이를 정확히 거부했다. clients/bridge의 해시 대상 전체에 Git 줄바꿈 변환을 막는 속성을 적용하고 shebang 파일은 LF를 유지한다. 설치된 바이트를 그대로 검증하며 런타임에서 해시 입력을 보정하지 않는다. 실제 변조도 계속 거부해야 한다.
- **실행 파일을 명시한다.** [package.json](../../package.json)의 dev 환경변수 할당과 format 계열의 따옴표가 남아 있다. 빌드·테스트·패키지 검증은 1~2단계에서 셸 의존을 정리했다.
- [CI](../../.github/workflows/ci.yml)에서 Windows 빌드와 테스트 실행기를 검증한다. 전체 테스트와 [릴리스](../../.github/workflows/release.yml#L30)는 Ubuntu에서 실행한다. Windows 배포본 설치와 macOS 회귀 검증은 추가로 필요하다.

## 2. 백엔드 기동과 프로세스 식별

[supervisor](../../src/coordinator-launch/supervisor.ts#L374)는 실행 파일 검증 후 [실행 소유권](../../src/coordinator-launch/ownership.ts#L232)을 얻는다. 이때 자기 프로세스의 생성 정보를 못 읽으면 종료 코드 1로 끝난다. Windows의 WMIC 의존성은 4단계에서 제거했다. PowerShell 실행이 제한된 환경에서도 진단과 복구 동작을 검증해야 한다.

- Windows에서는 동일한 프로세스 핸들에서 [GetProcessTimes](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-getprocesstimes)로 생성 시각을 읽고 PID 재사용을 구별한다. 동기·비동기 경로, 재시작 후 저장 기록 대조, 시간 제한과 진단을 일치시킨다. 식별값 일치는 종료 권한과 구분하고 대상 핸들을 검증한 후에만 종료한다.
- [실행 전 발급한 작업 식별자 조회](../../src/infra/custody-process-ticket.ts#L96)는 Windows에서 unknown을 반환한다. 프로세스 생성과 PID 기록 사이에 부모가 죽어도 소유한 실행 단위를 다시 찾을 수 있어야 한다. 접근 거부나 시간 초과를 부재로 기록하면 중복 실행이 가능해진다.
- [기동 상태 기록](../../src/infra/launch-status.ts#L348)이 실패해도 원래 오류와 저장 실패를 모두 표시한다. PID 조회 실패에 디렉터리 쓰기 권한만 안내하는 현재 진단도 수정한다.

## 3. 저장소와 파일 접근 권한

서로 다른 세 가지 실패가 있다. 각각 독립적으로 해결하고 강제 종료 후 복구를 시험한다.

1. **쓰기 완료 보장.** 이 PC에서 일반 파일과 디렉터리를 읽기 전용으로 연 뒤 fsync하면 모두 EPERM이었다. 읽기·쓰기 모드에서는 호출이 성공했지만 전원 손실 후 복구 보장은 별도 검증이 필요하다. [원자적 쓰기](../../src/runtime/real.ts#L1481)는 rename 후 [상위 디렉터리 동기화](../../src/runtime/real.ts#L1671)가 실패하면 false를 반환한다. 이미 새 파일이 보일 수 있으므로 재시도 시 기존 상태를 재확인해야 한다. [DB 형식 파일](../../src/store/db.ts#L400), [잠금 소유자 기록](../../src/infra/fs-lock.ts#L1038), [업그레이드 의도](../../src/infra/upgrade-intent.ts#L735), 작업 결과와 KB 격리 기록을 같은 기준으로 검토한다. 직접 fsync를 호출하는 경로도 포함한다.
2. **잠금 중 디렉터리 이동.** [새 저장소 세대 생성](../../src/store/epoch/mint.ts#L163)은 내부 [SQLite 잠금](../../src/infra/fs-lock.ts#L133)을 유지하며 생성 → 준비 → 발행 순서로 디렉터리를 이동한다. 일반 파일 또는 SQLite DB를 열어 둔 별도 실험에서도 상위 폴더 rename은 EPERM이었고 닫은 뒤 성공했다. 이동하지 않는 상위 경로에 생성 ID별 잠금을 두거나 고정된 디렉터리를 만들고 선택 레코드를 원자적으로 전환하는 설계를 검토한다. 정리 프로세스와 모든 독자가 같은 잠금 규칙을 써야 한다. 이동 직전에 잠금을 해제하는 방식은 경쟁 구간을 만든다.
3. **개인 파일 검증.** 0600으로 생성하고 chmod한 파일도 Node stat에서 0666으로 보였다. 이는 실제 ACL을 설명하지 않는다. [저장소 선택 레코드](../../src/store/active-store-selection.ts#L820), [bootstrap](../../src/provider-proxy/bootstrap-capsule.ts#L259)·[handoff](../../src/provider-proxy/handoff-capsule.ts#L494) 파일의 UID·모드 판정을 Windows 사용자 SID·소유자·접근 제어 목록 검증으로 구현한다. 생성 순간부터 비공개로 두고, 검사한 파일이 읽을 때 바뀌거나 junction으로 대체되는 경우도 거부한다.

## 4. 로컬 IPC와 단일 실행 보장

[coordinator](../../src/infra/path/coordinator.ts#L65)와 [proxy·guardian·reaper](../../src/infra/path/provider-proxy.ts#L136)가 .sock 경로를 만들고 길면 [/tmp](../../src/infra/path/unix-socket.ts#L20)로 이동한다. 실제 Node net 실험에서 일반 디스크 경로의 coordinator.sock은 listen 시 EACCES였고 Windows named pipe로는 연결과 데이터 왕복이 성공했다.

- [Node의 Windows IPC](https://nodejs.org/api/net.html#ipc-support)에 맞춰 주소 생성과 수명 관리를 분리한다. 사용자 SID, 정규화한 상태 루트, dev/prod, 역할과 인스턴스 식별자로 파이프 이름을 결정한다. 같은 상태 루트를 다른 표기로 열어도 coordinator 주소는 하나여야 한다.
- [주소 소유권 검사](../../src/coordinator/socket-address-claim.ts#L80), [서버 바인딩과 정리](../../src/transport/ipc/server.ts#L490), [교체 중 상태 조회](../../src/coordinator-launch/health.ts#L21), [provider 제어 채널](../../src/provider-proxy/control-endpoint.ts#L848)을 함께 변경한다. 파일 기반 잠금과 진단은 실제 상태 디렉터리에 남기고 파이프 이름에 lstat, chmod, unlink를 적용하지 않는다.
- [파이프 접근 제어](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights)를 명시하고 다른 사용자와 원격 연결을 차단한다. 동일 이름 선점, 동시 기동, 비정상 종료 후 재연결, 구버전에서 신버전으로 인계할 때 실제 소유자와 상태 응답을 검증한다.

## 5. Provider와 장기 작업의 생명주기

아래는 최초 조사 시 확인한 제약과 검증 항목이다. 현재 proxy를 통한 인계와 Windows 호스트 회수 결과는 위 6단계에 기록했다.

- [provider 서버 실행](../../src/coordinator/live/admission.ts#L567)은 [POSIX 프로세스 그룹 지원 검사](../../src/providers/host-admission.ts#L157)에서 막힌다. 장기 작업은 [부모](../../src/runtime/real.ts#L886)와 [wrapper](../../src/runtime/durable-cli-wrapper.ts#L623)가 각각 Windows를 거부한다. [프로세스 그룹 검증](../../src/infra/process-containment.ts#L278)과 [종료](../../src/infra/process-supervision.ts#L75)는 그룹 리더 PID와 음수 PID에 의존한다.
- Windows 구현 후보는 [Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)다. 자식이 후손을 만들기 전에 그룹 소속을 확정하고, 실행 실패 시에도 남은 프로세스를 추적한다. CLI 종료 후 계속할 작업, coordinator 교체 때 인계할 provider, 즉시 회수할 작업별로 핸들 소유자와 종료 시점을 정의한다. 공유 provider에서 작업 하나를 취소해도 다른 세션이 살아 있어야 한다. 정상 종료 요청 → 기한 경과 후 강제 회수 → 후손 부재 확인을 검증한다.
- [저장되는 실행 기록](../../src/store/provider-operation-record.ts#L96)에도 processGroupId가 있다. POSIX 그룹과 Windows 실행 단위를 구분할 수 있도록 기록 형식과 인계 프로토콜을 검토한다. 프로세스 내부의 핸들 숫자를 영속 식별자로 사용하지 않는다. 복구 권한을 증명하지 못한 작업은 사용자에게 정리 보류 상태로 남긴다.
- [실행 명령 변환](../../src/infra/windows-shell.ts#L5)은 단순 명령에 .cmd를 붙이고 Windows 셸 여부 검사에서 .exe까지 거부한다. [Codex](../../src/providers/codex/execution-plan.ts#L235), [Claude](../../src/providers/claude/execution-plan.ts#L297), [Claude print](../../src/providers/claude/appserver/server.ts#L329)에 영향을 준다. 실제 설치된 .exe와 npm 래퍼를 구분하고 인자 배열, 프로필 환경변수, PATH 대소문자, 공백·한글·따옴표·셸 특수문자를 보존한다. 일괄 shell=true 전환은 피한다.
- [Claude TUI](../../src/providers/claude/appserver/server.ts#L250)는 [별도 설치한 PTY](../configuration.md#L430)로 검사한다. 패키지 변경 시 21단계의 실제 계정 검사와 22단계의 핸들 회귀 검사를 다시 실행한다.

## 6. 플러그인과 사용자가 보는 동작

- 23~30단계에서 훅 실행, 세션 시작·종료, Git Bash 명령과 PowerShell 도구를 확인했다. 세 호스트에서 전체 플러그인 설치와 업데이트 후 실제 백엔드에 연결해 작업 대기와 재개를 검증한다.
- Codex와 Copilot의 사용자 지정 셸에서 훅 입력과 승인 동작을 비교한다. Claude의 Bash 전용 `job-wait-mod` 동작도 PowerShell 환경에서 별도로 확인한다.
- [equip 설치](../../src/expansion/install-only.ts#L15)는 Windows용 설치 방식이 필요하다. [탐색](../../clients/hooks/lib/equip-tools.mjs)은 Windows에서 `.exe`를 찾고 [시스템 드라이브](../../clients/hooks/lib/path-executable.mjs)의 PATH만 로컬로 본다. 다른 고정 드라이브에 설치한 도구는 찾지 않는다. KB는 한글 검색, 가져오기, Git 동기화·충돌 복구, 사용자 지정 vault까지 검증한다. Kiwi WASM 초기화 성공만으로 KB 전체를 판정할 수 없다.
- [작업 경로](../../src/runtime/canonical-work-dir.ts#L8)와 프로필은 드라이브 변경, UNC, junction, 대소문자, 긴 경로, 한글·공백을 시험한다. 테스트의 /repo 리터럴 실패와 실제 제품 결함을 구별한다. [호스트 자원 압력 관측](../../src/infra/host-pressure.ts#L158)도 Windows에서는 현재 관측 불가이므로 부하 상황에서의 동시 실행 제어를 비교한다.

## 구현 순서와 완료 기준

| 순서 | 먼저 증명할 동작 |
|---|---|
| 1. 빌드와 배포 | Windows에서 기본 체크아웃, 설치, 빌드, 테스트 진입, 패키지 검증이 성공한다. LF와 CRLF 설정 모두 배포 해시가 같고 손상된 번들은 거부한다. |
| 2. 기동과 저장 | 새 홈과 기존 홈에서 동시 시작, 상태 조회, 종료, 재시작이 된다. 저장 단계마다 프로세스를 중단해도 유효한 세대 하나를 선택하며 잠금 경합과 접근 거부를 구분한다. |
| 3. 실행과 복구 | Codex와 Claude의 신규·재개·취소, 공유 호스트, 장기 작업, MCP 후손 정리, PID 재사용, supervisor 손실과 버전 인계를 시험한다. 다른 세션을 종료하거나 같은 작업을 두 번 실행하지 않는다. |
| 4. 기능 동등성 | 세 호스트에서 설치와 업데이트, 훅, jobs wait·재개, workflow, discuss, KB, equip, HUD를 실행한다. 기존 호스트별 역할을 유지한다. 동일 시나리오에서 결과·오류 코드·저장 상태·남은 프로세스를 Linux와 macOS 결과와 비교한다. |
| 5. 출시 | Windows CI에서 기존 단위·불변조건·통합·저장소 초기화·수명주기 E2E를 실행한다. POSIX 전용 검증에는 동등한 Windows 검증을 추가한다. 실제 배포본으로 사용자 간 격리와 업그레이드 중 실행 중인 작업 보존을 확인한다. |

위 순서는 개발 중 검증 순서다. Windows 지원 완료 판정은 모든 단계가 대상이다. 이번 조사에서는 Linux·macOS 대조 실행, 실제 플러그인 호스트와 모델 호출, 장애 주입 및 전원 손실 시험을 수행하지 않았다.
