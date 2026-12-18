from datetime import date, datetime


def parse_date(text: str) -> date:
    text = text.strip()
    if "-" in text:
        return date.fromisoformat(text)
    return datetime.strptime(text, "%m/%d/%Y").date()
