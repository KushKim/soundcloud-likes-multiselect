# SoundCloud Likes Multi-Select

SoundCloud Likes 페이지(`https://soundcloud.com/you/likes`)와 내 플레이리스트 페이지(`https://soundcloud.com/<user>/sets/<playlist>`)에서 여러 트랙을 한 번에 선택하여 플레이리스트에 추가하거나 제거할 수 있는 Chrome 확장 프로그램(Manifest V3)입니다.

## 주요 기능

- **다중 선택 체크박스**: Likes 페이지(Grid / List 뷰) 및 내 플레이리스트 페이지의 각 트랙에 선택 버튼 추가
- **Shift + 클릭 범위 선택**: 첫 번째 곡과 마지막 곡을 `Shift` 키를 누른 채 클릭해 구간 일괄 선택
- **선택 트랙 미리보기 & 개별 제외**: 모달 상단 목록에서 선택한 곡을 확인하고 `×` 버튼으로 개별 제외
- **이미 담긴 곡 표시**: 기존 플레이리스트 선택 시 중복 여부(`이미 있음`)와 신규 추가 곡 수 사전 안내
- **플레이리스트 다중 제거**: 내가 만든 플레이리스트 페이지(`/sets/...`)에서 여러 곡을 선택해 한 번에 제거
- **새 플레이리스트 생성**: 선택한 곡들로 비공개/공개 플레이리스트 바로 생성 (`Esc` 키로 모달 닫기 지원)

## Chrome에 설치 및 실행하기

1. Chrome 주소창에 `chrome://extensions` 입력 후 이동합니다.
2. 오른쪽 상단의 **개발자 모드(Developer mode)** 토글을 켭니다.
3. **압축해제된 확장 프로그램을 로드합니다(Load unpacked)** 버튼을 클릭합니다.
4. 이 프로젝트 폴더(`soundcloud-likes-multiselect`)를 선택합니다.
5. SoundCloud에 로그인된 상태에서 [https://soundcloud.com/you/likes](https://soundcloud.com/you/likes) 또는 내 플레이리스트 페이지로 이동합니다.
